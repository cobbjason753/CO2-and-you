import { getAuth } from '@/lib/auth'
import { housesFor } from '@/lib/houses-core'
import { rateLimit } from '@/lib/ratelimit'
import {
  assistantEnabled,
  createConversation,
  ownConversation,
  runAssistantTurn,
  MAX_MESSAGE_CHARS,
  MAX_TURNS_PER_CONVERSATION,
  HOURLY_LIMIT,
  type AssistantEvent,
} from '@/lib/assistant/agent'

export const dynamic = 'force-dynamic'
// A reply with a couple of lookups usually takes 5–20 s; leave room for slow model responses.
export const maxDuration = 120

const err = (status: number, error: string) => Response.json({ error }, { status })

/**
 * POST { conversationId?: string, message: string } → newline-delimited JSON events
 * (see AssistantEvent). Signed-in customers only; the house is always the session's current one.
 */
export async function POST(req: Request) {
  if (!assistantEnabled()) return err(503, 'The help assistant is not available right now.')
  // JSON only: browsers can't send this content type cross-site without a CORS preflight.
  if (!req.headers.get('content-type')?.startsWith('application/json')) return err(415, 'Send JSON.')

  const auth = await getAuth()
  if (!auth || !auth.session.mfa_ok) return err(401, 'Please sign in again.')
  const { user, session } = auth
  const houses = await housesFor(user.id)
  const house = houses.find((h) => h.id === session.current_house_id) ?? houses[0]
  if (!house) return err(400, 'Add a house first.')

  let body: { conversationId?: unknown; message?: unknown }
  try {
    body = await req.json()
  } catch {
    return err(400, 'Send JSON.')
  }
  const text = typeof body.message === 'string' ? body.message.trim() : ''
  if (!text) return err(400, 'Type a question first.')
  if (text.length > MAX_MESSAGE_CHARS) return err(400, `Please keep messages under ${MAX_MESSAGE_CHARS} characters.`)

  let conversationId: string
  let model: string | undefined
  if (typeof body.conversationId === 'string' && /^[0-9a-f-]{36}$/.test(body.conversationId)) {
    const conv = await ownConversation(body.conversationId, user.id, house.id)
    if (!conv) return err(404, 'That chat has ended. Start a new one.')
    if (conv.turns >= MAX_TURNS_PER_CONVERSATION) return err(429, 'This chat is getting long. Start a new chat, or use “Talk to a person”.')
    conversationId = conv.id
    model = conv.model // a conversation stays on the model it started with
  } else {
    conversationId = ''
  }
  if (!(await rateLimit(`assistant:${user.id}`, HOURLY_LIMIT, 3600))) return err(429, "You've sent a lot of questions this hour. Please try again later, or use “Talk to a person”.")
  if (!conversationId) conversationId = await createConversation(user.id, house.id)

  const enc = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: AssistantEvent) => {
        try {
          controller.enqueue(enc.encode(JSON.stringify(e) + '\n'))
        } catch {
          // client went away; the turn still finishes and is stored
        }
      }
      emit({ type: 'conversation', id: conversationId })
      try {
        await runAssistantTurn({
          ctx: { user, house, conversationId },
          model: model ?? (await ownConversation(conversationId, user.id, house.id))!.model,
          userText: text,
          emit,
          signal: req.signal,
        })
      } catch (e) {
        console.error('assistant: turn failed', e)
        emit({ type: 'notice', text: 'Sorry, something went wrong on our side. Please try again in a minute.' })
      }
      emit({ type: 'done' })
      try {
        controller.close()
      } catch {}
    },
  })
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
  })
}
