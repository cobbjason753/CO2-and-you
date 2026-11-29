'use server'

import { q, one } from '@/lib/db'
import { requireHouse } from '@/lib/houses'
import { createSupportRequest, SupportRateLimited } from '@/lib/support'
import { ownConversation } from '@/lib/assistant/agent'

export type HandOffResult = { ok: true; requestId: number; email: string } | { ok: false; error: string }

/** "Talk to a person": opens a support request with the chat transcript attached. */
export async function talkToPerson(conversationId: string | null, note: string): Promise<HandOffResult> {
  const { user, house } = await requireHouse()
  note = String(note ?? '').trim().slice(0, 2000)
  const conv = conversationId ? await ownConversation(conversationId, user.id, house.id) : null
  if (conv?.support_request_id) return { ok: true, requestId: Number(conv.support_request_id), email: user.email }

  const lines = conv
    ? await q<{ role: string; text: string }>(
        `SELECT role, text FROM assistant_messages WHERE conversation_id = $1 AND visible AND text <> '' ORDER BY id DESC LIMIT 30`,
        [conv.id],
      )
    : []
  const transcript = lines
    .reverse()
    .map((m) => `${m.role === 'user' ? 'Customer' : 'Assistant'}: ${m.text}`)
    .join('\n\n')
  if (!note && !transcript) return { ok: false, error: 'Tell us briefly what you need help with.' }
  const firstQuestion = lines.find((m) => m.role === 'user')?.text
  const subject = (note || firstQuestion || 'Help request').replace(/\s+/g, ' ').slice(0, 80)
  const body = [note && `Customer's note: ${note}`, transcript && `Help assistant chat:\n\n${transcript}`].filter(Boolean).join('\n\n---\n\n')
  try {
    const id = await createSupportRequest(user, house, subject, body.slice(0, 5000), conv ? { assistant_conversation_id: conv.id } : {})
    if (conv) await q('UPDATE assistant_conversations SET support_request_id = $2 WHERE id = $1', [conv.id, id])
    return { ok: true, requestId: id, email: user.email }
  } catch (e) {
    if (e instanceof SupportRateLimited) return { ok: false, error: e.message }
    console.error(e)
    return { ok: false, error: 'Something went wrong. Please try again, or email us.' }
  }
}

/** Thumbs up / down on an answer (the latest one when messageId is null). */
export async function rateReply(conversationId: string, messageId: number | null, rating: 1 | -1): Promise<boolean> {
  const { user, house } = await requireHouse()
  if (rating !== 1 && rating !== -1) return false
  const conv = await ownConversation(conversationId, user.id, house.id)
  if (!conv) return false
  const target = await one<{ id: number }>(
    `SELECT id FROM assistant_messages
      WHERE conversation_id = $1 AND role = 'assistant' AND visible AND ($2::bigint IS NULL OR id = $2)
      ORDER BY id DESC LIMIT 1`,
    [conv.id, messageId],
  )
  if (!target) return false
  await q('UPDATE assistant_messages SET rating = $2 WHERE id = $1', [target.id, rating])
  return true
}
