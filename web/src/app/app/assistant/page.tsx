import { q, one } from '@/lib/db'
import { houseContext } from '@/lib/houses'
import { assistantEnabled } from '@/lib/assistant/agent'
import { AssistantChat, type ChatMessage } from '@/components/portal/assistant-chat'
import { Empty, LinkButton, Notice } from '@/components/ui'

export const metadata = { title: 'Help assistant' }

/** A chat is picked up again if it was used in the last day; otherwise a new one starts. */
const RESUME_HOURS = 24

export default async function AssistantPage({ searchParams }: { searchParams: Promise<{ new?: string }> }) {
  const sp = await searchParams
  const { user, house } = await houseContext()
  if (!house)
    return (
      <Empty title="Add a house first">
        The help assistant looks at your house&apos;s sensors. <LinkButton href="/app">Go to Home</LinkButton>
      </Empty>
    )
  if (!assistantEnabled())
    return (
      <Notice>
        The help assistant isn&apos;t available right now. See <a className="text-brand underline" href="/app/help">Help</a> or contact support from there.
      </Notice>
    )

  const conv = sp.new
    ? null
    : await one<{ id: string; support_request_id: number | null }>(
        `SELECT id, support_request_id FROM assistant_conversations
          WHERE user_id = $1 AND house_id = $2 AND updated_at > now() - make_interval(hours => $3)
          ORDER BY updated_at DESC LIMIT 1`,
        [user.id, house.id, RESUME_HOURS],
      )
  const messages = conv
    ? await q<{ id: number; role: 'user' | 'assistant'; text: string; rating: 1 | -1 | null }>(
        `SELECT id, role, text, rating FROM assistant_messages WHERE conversation_id = $1 AND visible AND text <> '' ORDER BY id`,
        [conv.id],
      )
    : []

  return (
    <AssistantChat
      key={conv?.id ?? 'new'}
      initialConversationId={conv?.id ?? null}
      initialMessages={messages.map((m): ChatMessage => ({ id: Number(m.id), role: m.role, text: m.text, rating: m.rating }))}
      initialSupportRequestId={conv?.support_request_id ? Number(conv.support_request_id) : null}
      houseName={house.name}
      email={user.email}
    />
  )
}
