'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { buttonClass, cx } from '@/components/ui'
import { talkToPerson, rateReply } from '@/app/app/assistant/actions'

export type ChatMessage = { id?: number; role: 'user' | 'assistant'; text: string; rating?: 1 | -1 | null }

const SUGGESTIONS = ['One of my sensors is offline', 'How do I set up a new sensor?', 'What does 1,200 ppm mean?', 'I changed my WiFi. What now?']

// ---------- tiny, safe formatter: paragraphs, "- " / "1. " lists, **bold**, app links ----------

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /\*\*([^*]+)\*\*|(\/app(?:\/[a-z-]+)*)/g
  let last = 0
  let m: RegExpExecArray | null
  let i = 0
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1]) out.push(<strong key={`${key}-b${i++}`}>{m[1]}</strong>)
    else
      out.push(
        <Link key={`${key}-l${i++}`} href={m[2]} className="text-brand underline">
          {m[2]}
        </Link>,
      )
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function FormattedText({ text }: { text: string }) {
  const blocks = text.trim().split(/\n{2,}/)
  return (
    <div className="space-y-2">
      {blocks.map((block, bi) => {
        const lines = block.split('\n').filter((l) => l.trim() !== '')
        const bullet = lines.every((l) => /^\s*[-•*]\s+/.test(l))
        const numbered = lines.every((l) => /^\s*\d+[.)]\s+/.test(l))
        if (lines.length && (bullet || numbered)) {
          const items = lines.map((l, li) => <li key={li}>{inline(l.replace(/^\s*([-•*]|\d+[.)])\s+/, ''), `${bi}-${li}`)}</li>)
          return numbered ? (
            <ol key={bi} className="list-decimal space-y-1 pl-5">
              {items}
            </ol>
          ) : (
            <ul key={bi} className="list-disc space-y-1 pl-5">
              {items}
            </ul>
          )
        }
        return (
          <p key={bi}>
            {lines.map((l, li) => (
              <span key={li}>
                {li > 0 && <br />}
                {inline(l.replace(/^#+\s*/, ''), `${bi}-${li}`)}
              </span>
            ))}
          </p>
        )
      })}
    </div>
  )
}

// ---------- chat ----------

type Event =
  | { type: 'conversation'; id: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; label: string }
  | { type: 'escalated'; requestId: number }
  | { type: 'notice'; text: string }
  | { type: 'done' }

export function AssistantChat({
  initialConversationId,
  initialMessages,
  houseName,
  email,
  initialSupportRequestId,
}: {
  initialConversationId: string | null
  initialMessages: ChatMessage[]
  houseName: string
  email: string
  initialSupportRequestId: number | null
}) {
  const [conversationId, setConversationId] = useState(initialConversationId)
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [supportId, setSupportId] = useState<number | null>(initialSupportRequestId)
  const [handOff, setHandOff] = useState<'closed' | 'open' | 'sending'>('closed')
  const [note, setNote] = useState('')
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, status, handOff, supportId])

  const updateLast = (fn: (m: ChatMessage) => ChatMessage) =>
    setMessages((ms) => {
      const copy = ms.slice()
      copy[copy.length - 1] = fn(copy[copy.length - 1])
      return copy
    })

  async function send(text: string) {
    text = text.trim()
    if (!text || busy) return
    setError(null)
    setBusy(true)
    setStatus('Thinking')
    setInput('')
    setMessages((ms) => [...ms, { role: 'user', text }, { role: 'assistant', text: '' }])
    try {
      const res = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, message: text }),
      })
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}))
        setMessages((ms) => ms.slice(0, -2))
        setInput(text)
        setError(j.error ?? 'Something went wrong. Please try again.')
        return
      }
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          let e: Event
          try {
            e = JSON.parse(line)
          } catch {
            continue
          }
          if (e.type === 'conversation') setConversationId(e.id)
          else if (e.type === 'text') {
            setStatus(null)
            updateLast((m) => ({ ...m, text: m.text + e.text }))
          } else if (e.type === 'notice') {
            setStatus(null)
            updateLast((m) => ({ ...m, text: e.text }))
          } else if (e.type === 'tool') setStatus(e.label)
          else if (e.type === 'escalated') setSupportId(e.requestId)
        }
      }
    } catch {
      updateLast((m) => (m.text ? m : { ...m, text: 'The connection dropped. Please try again.' }))
    } finally {
      setBusy(false)
      setStatus(null)
      setMessages((ms) => (ms.length && ms[ms.length - 1].role === 'assistant' && !ms[ms.length - 1].text ? ms.slice(0, -1) : ms))
      inputRef.current?.focus()
    }
  }

  async function rate(index: number, rating: 1 | -1) {
    const m = messages[index]
    if (!conversationId || m.rating === rating) return
    setMessages((ms) => ms.map((x, i) => (i === index ? { ...x, rating } : x)))
    await rateReply(conversationId, m.id ?? null, rating).catch(() => {})
  }

  async function submitHandOff() {
    setHandOff('sending')
    setError(null)
    const r = await talkToPerson(conversationId, note).catch(() => ({ ok: false as const, error: 'Something went wrong. Please try again.' }))
    if (r.ok) {
      setSupportId(r.requestId)
      setHandOff('closed')
      setNote('')
    } else {
      setError(r.error)
      setHandOff('open')
    }
  }

  const lastAssistant = messages.map((m) => m.role).lastIndexOf('assistant')

  return (
    <div className="flex min-h-[60vh] flex-col rounded-2xl border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <p className="font-semibold">Help assistant</p>
          <p className="text-xs text-muted">Setup, how-to and connection problems for {houseName}</p>
        </div>
        {messages.length > 0 && (
          <a href="/app/assistant?new=1" className={cx(buttonClass('secondary', 'sm'), 'shrink-0 whitespace-nowrap')}>
            New chat
          </a>
        )}
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4" aria-live="polite">
        {messages.length === 0 && (
          <div className="space-y-3">
            <p className="text-sm">
              Hi! I can answer questions about your sensors and the app, help you set up a sensor, and check why one isn&apos;t connecting. What can I help with?
            </p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" onClick={() => send(s)} disabled={busy} className="rounded-full border border-line bg-surface-2 px-3 py-1.5 text-sm hover:border-brand">
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) =>
          m.role === 'user' ? (
            <div key={i} className="flex justify-end">
              <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand px-3.5 py-2 text-sm text-brand-ink">{m.text}</div>
            </div>
          ) : (
            <div key={i} className="flex flex-col items-start">
              <div className="max-w-[90%] rounded-2xl rounded-bl-md bg-surface-2 px-3.5 py-2 text-sm">
                {m.text ? <FormattedText text={m.text} /> : <span className="text-muted">…</span>}
              </div>
              {i === lastAssistant && !busy && m.text && conversationId && (
                <div className="mt-1 flex items-center gap-1 text-xs text-muted">
                  <span>Helpful?</span>
                  <button type="button" aria-label="Yes, helpful" onClick={() => rate(i, 1)} className={cx('rounded px-1.5 py-0.5 hover:bg-surface-2', m.rating === 1 && 'bg-good-soft text-good')}>
                    👍
                  </button>
                  <button type="button" aria-label="Not helpful" onClick={() => rate(i, -1)} className={cx('rounded px-1.5 py-0.5 hover:bg-surface-2', m.rating === -1 && 'bg-poor-soft text-poor')}>
                    👎
                  </button>
                </div>
              )}
            </div>
          ),
        )}
        {status && (
          <p className="flex items-center gap-2 text-xs text-muted">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-brand" aria-hidden />
            {status}…
          </p>
        )}
        {supportId && (
          <div className="rounded-xl border border-good/30 bg-good-soft px-3.5 py-2 text-sm">
            Passed to our support team (request #{supportId}). They&apos;ll reply to {email}.
          </div>
        )}
        {handOff !== 'closed' && !supportId && (
          <div className="space-y-2 rounded-xl border border-line p-3">
            <p className="text-sm font-medium">Talk to a person</p>
            <p className="text-xs text-muted">We&apos;ll send this chat and your sensors&apos; status to our support team. They reply by email to {email}.</p>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              maxLength={2000}
              placeholder={messages.length ? 'Anything to add? (optional)' : 'What do you need help with?'}
              className="block w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
            />
            <div className="flex gap-2">
              <button type="button" onClick={submitHandOff} disabled={handOff === 'sending'} className={buttonClass('primary', 'sm')}>
                {handOff === 'sending' ? 'Sending…' : 'Send to support'}
              </button>
              <button type="button" onClick={() => setHandOff('closed')} className={buttonClass('ghost', 'sm')}>
                Cancel
              </button>
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {error && <p className="px-4 pb-2 text-sm text-poor">{error}</p>}
      <form
        className="flex items-end gap-2 border-t border-line p-3"
        onSubmit={(e) => {
          e.preventDefault()
          send(input)
        }}
      >
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send(input)
            }
          }}
          rows={1}
          maxLength={2000}
          placeholder="Ask a question…"
          aria-label="Your question"
          className="block max-h-40 min-h-11 w-full resize-none rounded-xl border border-line bg-surface px-3 py-2.5 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/30"
        />
        <button type="submit" disabled={busy || !input.trim()} className={buttonClass('primary')}>
          Send
        </button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3 text-xs text-muted">
        <span>Answers are generated by AI and can be wrong. Chats are saved so our team can follow up.</span>
        {!supportId && handOff === 'closed' && (
          <button type="button" onClick={() => setHandOff('open')} className="font-semibold text-brand">
            Talk to a person
          </button>
        )}
      </div>
    </div>
  )
}
