import Link from 'next/link'
import { q, one } from '@/lib/db'
import { Card, PageHeader, Table, Badge, Empty, Input, Select, buttonClass } from '@/components/ui'
import { estimateCost, fmtUsd } from '@/lib/assistant/cost'
import { assistantEnabled, assistantModel } from '@/lib/assistant/agent'

export const metadata = { title: 'Help assistant' }

export default async function AssistantAdminPage({ searchParams }: { searchParams: Promise<{ q?: string; f?: string }> }) {
  const sp = await searchParams
  const term = (sp.q ?? '').trim()
  const filter = ['down', 'escalated'].includes(sp.f ?? '') ? sp.f! : ''
  const rows = await q<any>(
    `SELECT c.*, u.email, h.name AS house_name,
            (SELECT text FROM assistant_messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.visible ORDER BY id LIMIT 1) AS first_question,
            (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.visible) AS turns,
            (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id AND m.rating = 1) AS ups,
            (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id AND m.rating = -1) AS downs
       FROM assistant_conversations c JOIN users u ON u.id = c.user_id LEFT JOIN houses h ON h.id = c.house_id
      WHERE ($1 = '' OR u.email ILIKE '%' || $1 || '%' OR c.house_id ILIKE '%' || $1 || '%'
             OR EXISTS (SELECT 1 FROM assistant_messages m WHERE m.conversation_id = c.id AND m.text ILIKE '%' || $1 || '%'))
        AND ($2 <> 'down' OR EXISTS (SELECT 1 FROM assistant_messages m WHERE m.conversation_id = c.id AND m.rating = -1))
        AND ($2 <> 'escalated' OR c.support_request_id IS NOT NULL)
      ORDER BY c.updated_at DESC LIMIT 100`,
    [term, filter],
  )
  const stats = await one<any>(
    `SELECT count(*)::int AS chats, count(support_request_id)::int AS escalated,
            coalesce(sum(input_tokens), 0) AS input_tokens, coalesce(sum(output_tokens), 0) AS output_tokens,
            coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens, coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
            (SELECT count(*) FILTER (WHERE rating = 1)::int FROM assistant_messages m JOIN assistant_conversations c2 ON c2.id = m.conversation_id WHERE c2.created_at > now() - interval '30 days') AS ups,
            (SELECT count(*) FILTER (WHERE rating = -1)::int FROM assistant_messages m JOIN assistant_conversations c2 ON c2.id = m.conversation_id WHERE c2.created_at > now() - interval '30 days') AS downs
       FROM assistant_conversations WHERE created_at > now() - interval '30 days'`,
  )
  const cost30 = estimateCost(assistantModel(), stats)
  return (
    <div className="space-y-4">
      <PageHeader
        title="Help assistant"
        sub={assistantEnabled() ? `Customer chats · model ${assistantModel()}` : 'Off: set ANTHROPIC_API_KEY to turn the assistant on for customers.'}
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Chats (30 days)', stats.chats],
          ['Handed to support', stats.chats ? `${stats.escalated} (${Math.round((100 * stats.escalated) / stats.chats)}%)` : '0'],
          ['Ratings 👍 / 👎', `${stats.ups} / ${stats.downs}`],
          ['Est. model cost (30 days)', fmtUsd(cost30)],
        ].map(([label, value]) => (
          <Card key={label as string}>
            <p className="text-xs text-muted">{label}</p>
            <p className="mt-1 text-xl font-bold">{value}</p>
          </Card>
        ))}
      </div>
      <form className="flex flex-wrap gap-2">
        <Input name="q" defaultValue={term} placeholder="Search email, HOUSE_ID or message text" className="max-w-md" />
        <Select name="f" defaultValue={filter} className="max-w-48">
          <option value="">All chats</option>
          <option value="down">Rated 👎</option>
          <option value="escalated">Handed to support</option>
        </Select>
        <button className={buttonClass('secondary')}>Filter</button>
      </form>
      {rows.length === 0 ? (
        <Empty title="No chats yet" />
      ) : (
        <Card>
          <Table head={['Last message', 'Customer', 'First question', 'Turns', 'Rating', 'Support', 'Est. cost']}>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-line align-top last:border-0">
                <td className="whitespace-nowrap px-3 py-2 text-xs">
                  <Link className="text-brand" href={`/admin/assistant/${r.id}`}>
                    {new Date(r.updated_at).toLocaleString('en-US')}
                  </Link>
                </td>
                <td className="px-3 py-2 text-xs">
                  {r.email}
                  <div className="text-muted">{r.house_name ?? r.house_id}</div>
                </td>
                <td className="max-w-80 px-3 py-2">{(r.first_question ?? '').slice(0, 140)}</td>
                <td className="px-3 py-2">{r.turns}</td>
                <td className="px-3 py-2 text-xs">{r.ups || r.downs ? `👍 ${r.ups} · 👎 ${r.downs}` : '—'}</td>
                <td className="px-3 py-2">{r.support_request_id ? <Badge tone="fair">#{r.support_request_id}</Badge> : '—'}</td>
                <td className="px-3 py-2 text-xs">{fmtUsd(estimateCost(r.model, r))}</td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
    </div>
  )
}
