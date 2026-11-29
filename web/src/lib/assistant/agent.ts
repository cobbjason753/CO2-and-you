// One customer turn of the help assistant: load the conversation, call Claude with the tools,
// run the tools it asks for, and stream the reply back. Every turn is stored exactly as the API
// returned it and replayed unchanged next time (thinking blocks are only valid in the conversation
// and order they were produced in, so the history is append-only).

import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { q, one, tx } from '../db'
import { ASSISTANT_SYSTEM_PROMPT } from './knowledge'
import { TOOLS, TOOL_LABELS, runTool, type ToolCtx } from './tools'

type Block = Anthropic.Beta.BetaContentBlock
type MessageParam = Anthropic.Beta.BetaMessageParam

/** Default model. Override with ASSISTANT_MODEL (for example claude-sonnet-5-5 or claude-haiku-5-5 to lower cost). */
export const DEFAULT_MODEL = 'claude-opus-5-5'
export const assistantModel = () => process.env.ASSISTANT_MODEL || DEFAULT_MODEL
/** The chat is offered only when the server has Anthropic credentials. */
export const assistantEnabled = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)

export const MAX_MESSAGE_CHARS = 2000
/** Customer messages per conversation before we ask them to start a new chat (keeps cost and context bounded). */
export const MAX_TURNS_PER_CONVERSATION = 40
/** Customer messages per user per hour. */
export const HOURLY_LIMIT = 30
/** Model calls per customer message (each tool round is one). */
const MAX_STEPS = 6

export const FALLBACK_TEXT = {
  refusal: "Sorry, I can't help with that one here. Use “Talk to a person” and our support team will pick it up.",
  error: 'Sorry, something went wrong on our side. Please try again in a minute, or use “Talk to a person”.',
  busy: "I'm getting a lot of questions right now. Please try again in a minute, or use “Talk to a person”.",
  steps: "I couldn't finish looking into that. Use “Talk to a person” and our support team will take it from here.",
  truncated: 'Sorry, my answer got cut off. Could you ask that again, maybe in a shorter way?',
}

export type AssistantEvent =
  | { type: 'conversation'; id: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; label: string }
  | { type: 'escalated'; requestId: number }
  /** Replaces whatever was streamed for this reply (after a refusal, error or cut-off). */
  | { type: 'notice'; text: string }
  | { type: 'done' }

/** The parts of the SDK client the loop uses, so tests can pass a stand-in. */
export type StreamingClient = {
  beta: { messages: { stream: (params: BetaMessageStreamParams, opts?: { signal?: AbortSignal }) => { on(ev: 'text', cb: (delta: string) => void): unknown; finalMessage(): Promise<Anthropic.Beta.BetaMessage> } } }
}

let sharedClient: Anthropic | null = null
export function anthropicClient(): Anthropic {
  if (!sharedClient) sharedClient = new Anthropic({ maxRetries: 2, timeout: 120_000 })
  return sharedClient
}

/** Plain text of a turn, as the customer saw it. */
export const textOf = (content: Block[]) =>
  content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim()

/**
 * After a server-side fallback (another model took over part-way), the blocks before the last
 * `fallback` marker that belong to the declined attempt must not be echoed back: thinking and
 * tool calls are dropped, text and the marker itself stay where they were.
 */
export function sanitizeForReplay(content: Block[]): Block[] {
  const last = content.map((b) => b.type).lastIndexOf('fallback')
  if (last < 0) return content
  return content.filter((b, i) => i >= last || !['thinking', 'redacted_thinking', 'tool_use', 'server_tool_use'].includes(b.type))
}

/** Tool calls Claude wants run this step (only the ones after a fallback marker, if any). */
export function pendingToolCalls(content: Block[]): Anthropic.Beta.BetaToolUseBlock[] {
  const last = content.map((b) => b.type).lastIndexOf('fallback')
  return content.filter((b, i): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && i > last)
}

export async function loadHistory(conversationId: string): Promise<MessageParam[]> {
  const rows = await q<{ role: 'user' | 'assistant'; content: any }>('SELECT role, content FROM assistant_messages WHERE conversation_id = $1 ORDER BY id', [conversationId])
  return rows.map((r) => ({ role: r.role, content: r.content }))
}

export async function createConversation(userId: string, houseId: string): Promise<string> {
  const row = await one<{ id: string }>('INSERT INTO assistant_conversations (user_id, house_id, model) VALUES ($1,$2,$3) RETURNING id', [userId, houseId, assistantModel()])
  return row!.id
}

/** The customer's own conversation in this house, or null. */
export async function ownConversation(conversationId: string, userId: string, houseId: string) {
  return one<{ id: string; model: string; support_request_id: number | null; turns: number }>(
    `SELECT c.id, c.model, c.support_request_id,
            (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.visible) AS turns
       FROM assistant_conversations c WHERE c.id = $1 AND c.user_id = $2 AND c.house_id = $3`,
    [conversationId, userId, houseId],
  )
}

async function addUsage(conversationId: string, u: Anthropic.Beta.BetaUsage | undefined) {
  if (!u) return
  await q(
    `UPDATE assistant_conversations SET input_tokens = input_tokens + $2, cache_read_tokens = cache_read_tokens + $3,
            cache_write_tokens = cache_write_tokens + $4, output_tokens = output_tokens + $5, updated_at = now() WHERE id = $1`,
    [conversationId, u.input_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, u.output_tokens ?? 0],
  )
}

const insertMessage = (conversationId: string, role: 'user' | 'assistant', content: unknown, text: string, visible: boolean, c?: Parameters<typeof q>[2]) =>
  q('INSERT INTO assistant_messages (conversation_id, role, content, text, visible) VALUES ($1,$2,$3,$4,$5)', [conversationId, role, JSON.stringify(content), text, visible], c)

/** A short closing reply stored as a plain assistant turn (no thinking), so the history stays valid. */
async function closeWith(conversationId: string, text: string, emit: (e: AssistantEvent) => void) {
  await insertMessage(conversationId, 'assistant', [{ type: 'text', text }], text, true)
  emit({ type: 'notice', text })
}

/**
 * Runs one customer message to completion. The customer's message has already passed the
 * length and rate checks. Emits text as it streams; never throws for model-side problems
 * (it stores and shows a short apology instead), so the conversation always stays usable.
 */
export async function runAssistantTurn(opts: {
  ctx: ToolCtx
  model: string
  userText: string
  emit: (e: AssistantEvent) => void
  signal?: AbortSignal
  client?: StreamingClient
}): Promise<void> {
  const { ctx, model, emit, signal } = opts
  const client = opts.client ?? anthropicClient()
  const conv = ctx.conversationId
  await insertMessage(conv, 'user', [{ type: 'text', text: opts.userText }], opts.userText, true)
  const messages = await loadHistory(conv)

  for (let step = 0; step < MAX_STEPS; step++) {
    let message: Anthropic.Beta.BetaMessage
    try {
      const stream = client.beta.messages.stream(
        {
          model,
          max_tokens: 16000,
          system: [{ type: 'text', text: ASSISTANT_SYSTEM_PROMPT }],
          tools: TOOLS,
          messages,
          // Caches the system prompt, tools and the conversation so far; each turn re-reads it cheaply.
          cache_control: { type: 'ephemeral' },
          // First-line support is mostly lookup and short answers; low effort keeps replies quick and cheap.
          output_config: { effort: 'low' },
          // If a safety classifier declines, the API retries on a suitable model within the same call.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        },
        { signal },
      )
      stream.on('text', (delta) => emit({ type: 'text', text: delta }))
      message = await stream.finalMessage()
    } catch (e) {
      if (signal?.aborted) return // customer closed the chat; nothing half-written was stored
      console.error('assistant: model call failed', e)
      const busy = e instanceof Anthropic.RateLimitError || (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 503))
      await closeWith(conv, busy ? FALLBACK_TEXT.busy : FALLBACK_TEXT.error, emit)
      return
    }
    await addUsage(conv, message.usage)

    if (message.stop_reason === 'refusal') {
      // Content is empty or a partial answer; discard it and leave a short, valid assistant turn.
      await closeWith(conv, FALLBACK_TEXT.refusal, emit)
      return
    }
    if (message.stop_reason === 'max_tokens') {
      const text = textOf(message.content) || FALLBACK_TEXT.truncated
      await closeWith(conv, text === FALLBACK_TEXT.truncated ? text : `${text}…`, emit)
      return
    }

    const content = sanitizeForReplay(message.content)
    const calls = message.stop_reason === 'tool_use' ? pendingToolCalls(content) : []
    if (calls.length === 0) {
      await insertMessage(conv, 'assistant', content, textOf(content), true)
      return
    }

    // Run every tool call of this step, then store the call and its results together, so an
    // interrupted request never leaves a tool call without its result in the history.
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
    for (const call of calls) {
      emit({ type: 'tool', label: TOOL_LABELS[call.name] ?? 'Looking that up' })
      let out
      try {
        out = await runTool(call.name, call.input, ctx)
      } catch (e) {
        console.error('assistant: tool failed', call.name, e)
        out = { content: 'The lookup failed on our side. Apologise and offer to pass this to support.', isError: true }
      }
      if (out.supportRequestId) {
        await q('UPDATE assistant_conversations SET support_request_id = $2 WHERE id = $1', [conv, out.supportRequestId])
        emit({ type: 'escalated', requestId: out.supportRequestId })
      }
      results.push({ type: 'tool_result', tool_use_id: call.id, content: out.content, ...(out.isError ? { is_error: true } : {}) })
    }
    await tx(async (c) => {
      await insertMessage(conv, 'assistant', content, textOf(content), textOf(content) !== '', c)
      await insertMessage(conv, 'user', results, '', false, c)
    })
    messages.push({ role: 'assistant', content }, { role: 'user', content: results })
    if (textOf(content)) emit({ type: 'text', text: '\n\n' })
  }
  await closeWith(conv, FALLBACK_TEXT.steps, emit)
}
