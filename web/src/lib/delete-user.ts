import 'server-only'
import { q, one, type Db } from '@/lib/db'
import { unassignDevice } from '@/lib/devices'
import { UserError } from '@/lib/action'
import { audit, type Actor } from '@/lib/audit'

/** Houses that go with this user: the ones nobody else owns. */
export async function soleHouses(userId: string, c?: Db): Promise<string[]> {
  const rows = await q<{ house_id: string }>(
    `SELECT m.house_id FROM house_members m WHERE m.user_id = $1 AND m.role = 'owner'
       AND NOT EXISTS (SELECT 1 FROM house_members o WHERE o.house_id = m.house_id AND o.role = 'owner' AND o.user_id <> $1)`,
    [userId],
    c,
  )
  return rows.map((r) => r.house_id)
}

/**
 * Deletes a user, plus the houses only they own with all readings; the sensors in those are released
 * so someone else can claim them. Orders, support requests and the audit log stay. Returns the houses
 * deleted. Call in a transaction, and write the audit entry in the same one: Fleet health matches it
 * to the released sensors by its timestamp.
 */
export async function deleteUserData(c: Db, userId: string): Promise<string[]> {
  const houses = await soleHouses(userId, c)
  for (const houseId of houses) {
    const devs = await q<{ id: string }>('SELECT id FROM devices WHERE house_id = $1', [houseId], c)
    for (const d of devs) await unassignDevice(c, d.id, 'in_stock')
    await q('DELETE FROM readings WHERE house_id = $1', [houseId], c)
    await q('DELETE FROM houses WHERE id = $1', [houseId], c)
  }
  // Left from when a former staff member packed orders or added firmware; the audit log still has it.
  await q('UPDATE order_units SET scanned_by = NULL WHERE scanned_by = $1', [userId], c)
  await q('UPDATE firmware_releases SET created_by = NULL WHERE created_by = $1', [userId], c)
  await q('DELETE FROM users WHERE id = $1', [userId], c)
  return houses
}

/** What has to be sorted out before an admin can delete this user, or null if nothing. */
export async function deleteBlocker(userId: string, c?: Db): Promise<string | null> {
  const u = await one<{ role: string }>('SELECT role FROM users WHERE id = $1', [userId], c)
  if (!u) return 'This user no longer exists.'
  if (u.role !== 'customer') return 'This is a staff account. Change its role to Customer on the Staff page first.'
  const sub = await one<{ id: string; status: string }>(
    `SELECT id, status FROM subscriptions WHERE user_id = $1 AND id NOT LIKE 'manual-%' AND status NOT IN ('canceled','incomplete_expired') LIMIT 1`,
    [userId],
    c,
  )
  if (sub) return `Their subscription is ${sub.status}, and Stripe would keep charging them. Cancel ${sub.id} in Stripe first.`
  const order = await one<{ number: number }>(`SELECT number FROM orders WHERE user_id = $1 AND status = 'paid' ORDER BY number LIMIT 1`, [userId], c)
  if (order) return `Order #${order.number} hasn't shipped yet. Ship or cancel it first.`
  return null
}

/** An admin deletes a customer. `typedEmail` must match the account, as proof it's the intended one. */
export async function deleteUserAsAdmin(c: Db, userId: string, typedEmail: string, actor: NonNullable<Actor>, ip = ''): Promise<{ email: string }> {
  const u = await one<{ email: string }>('SELECT email FROM users WHERE id = $1 FOR UPDATE', [userId], c)
  if (!u) throw new UserError('This user no longer exists.')
  if (userId === actor.id) throw new UserError("You can't delete your own account here.")
  if (typedEmail.trim().toLowerCase() !== u.email.toLowerCase()) throw new UserError(`That doesn't match. Type ${u.email} to confirm.`)
  const blocker = await deleteBlocker(userId, c)
  if (blocker) throw new UserError(blocker)
  // Not billed through Stripe, so nothing else would ever end it.
  await q(`UPDATE subscriptions SET status = 'canceled', canceled_at = now(), updated_at = now() WHERE user_id = $1 AND id LIKE 'manual-%' AND status <> 'canceled'`, [userId], c)
  const houses = await deleteUserData(c, userId)
  await audit(actor, 'user.deleted_by_admin', { type: 'user', id: userId }, { email: u.email, houses_deleted: houses }, ip, c)
  return { email: u.email }
}
