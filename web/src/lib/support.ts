import { q, one } from './db'
import { env } from './env'
import { sendEmail } from './email'
import { rateLimit } from './ratelimit'
import type { HouseRef } from './houses-core'

export type SupportUser = { id: string; email: string; name?: string | null }

/** Thrown when a customer has sent too many support requests in the last hour. */
export class SupportRateLimited extends Error {
  constructor() {
    super('Too many messages. Try again in an hour.')
  }
}

/**
 * Opens a support request for a house, with the house's sensor status attached so support
 * doesn't have to ask, and emails it to the support address. Used by the Help page form, the
 * help assistant's hand-off and its "Talk to a person" button.
 */
export async function createSupportRequest(
  user: SupportUser,
  house: Pick<HouseRef, 'id' | 'name'>,
  subject: string,
  body: string,
  extra: Record<string, unknown> = {},
): Promise<number> {
  if (!(await rateLimit(`support:${user.id}`, 5, 3600))) throw new SupportRateLimited()
  subject = subject.trim().slice(0, 120)
  body = body.trim().slice(0, 5000)
  const devices = await q(
    `SELECT d.id, r.name AS room, d.fw_version, d.last_seen_at, d.last_rssi, d.last_co2, d.status
       FROM devices d LEFT JOIN rooms r ON r.id = d.room_id WHERE d.house_id = $1`,
    [house.id],
  )
  const context = { house_id: house.id, house_name: house.name, devices, ...extra }
  const row = await one<{ id: number }>(
    'INSERT INTO support_requests (user_id, house_id, email, subject, body, context) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [user.id, house.id, user.email, subject, body, JSON.stringify(context)],
  )
  const id = Number(row!.id)
  const deviceLines = devices.map(
    (x: any) =>
      `${x.id} · ${x.room ?? 'unnamed'} · fw ${x.fw_version ?? '?'} · last seen ${x.last_seen_at ? new Date(x.last_seen_at).toISOString() : 'never'} · RSSI ${x.last_rssi ?? '?'}`,
  )
  const extraLines = typeof extra.assistant_conversation_id === 'string' ? [`Help assistant chat: ${env.appUrl()}/admin/assistant/${extra.assistant_conversation_id}`] : []
  await sendEmail(env.supportEmail(), `[Support #${id}] ${subject}`, subject, [
    { p: `From ${user.name || ''} <${user.email}>` },
    { p: body },
    ...extraLines.map((p) => ({ p })),
    { small: `House ${house.id} (${house.name})` },
    ...deviceLines.map((small) => ({ small })),
  ], 'support')
  return id
}
