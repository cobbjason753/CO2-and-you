import Link from 'next/link'
import { notFound } from 'next/navigation'
import { q, one } from '@/lib/db'
import { requireStaff, clientIp } from '@/lib/auth'
import { audit } from '@/lib/audit'
import { Card, PageHeader, Badge } from '@/components/ui'
import { FormattedText } from '@/components/portal/assistant-chat'
import { estimateCost, fmtUsd } from '@/lib/assistant/cost'

export const metadata = { title: 'Help assistant chat' }

type Block = { type: string; name?: string; input?: unknown; content?: unknown; is_error?: boolean; text?: string }

export default async function AssistantChatAdminPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound()
  const { user } = await requireStaff()
  const conv = await one<any>(
    `SELECT c.*, u.email, u.name AS user_name, h.name AS house_name FROM assistant_conversations c
       JOIN users u ON u.id = c.user_id LEFT JOIN houses h ON h.id = c.house_id WHERE c.id = $1`,
    [id],
  )
  if (!conv) notFound()
  // Chats can show when people are home; reading one is logged like other customer data.
  await audit({ id: user.id, email: user.email }, 'assistant.view', { type: 'user', id: conv.user_id }, { conversation: id }, await clientIp())
  const msgs = await q<{ id: number; role: string; content: Block[]; text: string; visible: boolean; rating: number | null; created_at: Date }>(
    'SELECT id, role, content, text, visible, rating, created_at FROM assistant_messages WHERE conversation_id = $1 ORDER BY id',
    [id],
  )
  return (
    <div className="space-y-4">
      <PageHeader
        title="Help assistant chat"
        sub={
          <>
            <Link className="text-brand" href={`/admin/customers/${conv.user_id}`}>
              {conv.email}
            </Link>{' '}
            · {conv.house_name ?? conv.house_id} · {conv.model} · started {new Date(conv.created_at).toLocaleString('en-US')} · est. {fmtUsd(estimateCost(conv.model, conv))}
            {conv.support_request_id && (
              <>
                {' '}
                · <Link className="text-brand" href="/admin/support">support request #{conv.support_request_id}</Link>
              </>
            )}
          </>
        }
      />
      <Card>
        <ol className="space-y-3">
          {msgs.map((m) => {
            const blocks = Array.isArray(m.content) ? m.content : []
            const calls = blocks.filter((b) => b.type === 'tool_use')
            const results = blocks.filter((b) => b.type === 'tool_result')
            return (
              <li key={m.id} className="space-y-1">
                {m.text && (
                  <div className={m.role === 'user' ? 'rounded-xl bg-brand-soft/60 px-3 py-2 text-sm' : 'rounded-xl bg-surface-2 px-3 py-2 text-sm'}>
                    <p className="mb-1 text-xs font-semibold text-muted">
                      {m.role === 'user' ? 'Customer' : 'Assistant'} · {new Date(m.created_at).toLocaleTimeString('en-US')}
                      {m.rating === 1 && <Badge tone="good">👍</Badge>}
                      {m.rating === -1 && <Badge tone="poor">👎</Badge>}
                    </p>
                    {m.role === 'user' ? <p className="whitespace-pre-wrap">{m.text}</p> : <FormattedText text={m.text} />}
                  </div>
                )}
                {calls.map((b, i) => (
                  <details key={`c${i}`} className="text-xs text-muted">
                    <summary className="cursor-pointer">Tool call: {b.name}</summary>
                    <pre className="mt-1 overflow-x-auto rounded bg-surface-2 p-2">{JSON.stringify(b.input, null, 2)}</pre>
                  </details>
                ))}
                {results.map((b, i) => (
                  <details key={`r${i}`} className={b.is_error ? 'text-xs text-poor' : 'text-xs text-muted'}>
                    <summary className="cursor-pointer">Tool result{b.is_error ? ' (error)' : ''}</summary>
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-surface-2 p-2">{formatResult(b.content)}</pre>
                  </details>
                ))}
              </li>
            )
          })}
        </ol>
      </Card>
    </div>
  )
}

function formatResult(content: unknown): string {
  const s = typeof content === 'string' ? content : JSON.stringify(content)
  try {
    return JSON.stringify(JSON.parse(s), null, 2)
  } catch {
    return s
  }
}
