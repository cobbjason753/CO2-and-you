import { describe, it, expect } from 'vitest'
import { q, one, tx } from '../src/lib/db'
import { deleteUserAsAdmin } from '../src/lib/delete-user'
import { createHouse } from '../src/lib/houses-core'
import { assignDevice } from '../src/lib/devices'
import { createOrder } from '../src/lib/orders'
import { provisioned, enroll, upload, nowS } from './helpers'

const newUser = async (role = 'customer') =>
  (await one<{ id: string; email: string }>(`INSERT INTO users (email, role) VALUES (gen_random_uuid() || '@example.com', $1) RETURNING id, email`, [role]))!
const exists = (id: string) => one('SELECT 1 FROM users WHERE id = $1', [id])
const n = async (sql: string, p: unknown[]) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, p))!.n

describe('admin deletes a user', () => {
  const del = async (u: { id: string; email: string }, typed = u.email, actor?: { id: string; email: string }) => {
    const a = actor ?? (await newUser('admin'))
    return tx((c) => deleteUserAsAdmin(c, u.id, typed, a))
  }

  it('deletes the account and houses only they own, releases sensors, keeps shared houses and other people', async () => {
    const u = await newUser()
    const partner = await newUser()
    const viewer = await newUser()
    const own = await tx((c) => createHouse(c, u.id))
    const shared = await tx((c) => createHouse(c, u.id))
    await q(`INSERT INTO house_members (house_id, user_id, role) VALUES ($1,$2,'owner'), ($3,$4,'viewer')`, [shared, partner.id, own, viewer.id])
    const [a, b] = [await provisioned(), await provisioned()]
    for (const [d, h] of [[a, own], [b, shared]] as const) {
      await enroll(d)
      await tx((c) => assignDevice(c, d.id, h, 'claim'))
      await upload(d, [[nowS(), 600, 21, 40]])
    }
    await q(`INSERT INTO sessions (id_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '1 day')`, [`s-${u.id}`, u.id])
    await q(`INSERT INTO subscriptions (id, user_id, status) VALUES ($1,$2,'active')`, [`manual-${u.id}`, u.id])

    expect(await del(u, ` ${u.email.toUpperCase()} `)).toEqual({ email: u.email })
    expect(await exists(u.id)).toBeNull()
    expect(await n('sessions WHERE user_id = $1', [u.id])).toBe(0)
    expect(await n('houses WHERE id = $1', [own])).toBe(0)
    expect(await n('readings WHERE house_id = $1', [own])).toBe(0)
    expect(await one('SELECT house_id, status FROM devices WHERE id = $1', [a.id])).toEqual({ house_id: null, status: 'in_stock' })
    expect(await exists(partner.id)).toBeTruthy()
    expect(await exists(viewer.id)).toBeTruthy()
    expect(await n('readings WHERE house_id = $1', [shared])).toBe(1)
    expect((await one<{ house_id: string }>('SELECT house_id FROM devices WHERE id = $1', [b.id]))!.house_id).toBe(shared)
    expect((await one<{ status: string }>('SELECT status FROM subscriptions WHERE id = $1', [`manual-${u.id}`]))!.status).toBe('canceled')
    expect((await one<{ details: any }>(`SELECT details FROM audit_log WHERE action = 'user.deleted_by_admin' AND target_id = $1`, [u.id]))!.details).toEqual({ email: u.email, houses_deleted: [own] })
  })

  it('refuses a wrong confirmation, staff accounts and yourself', async () => {
    const u = await newUser()
    await expect(del(u, '')).rejects.toThrow("doesn't match")
    await expect(del(u, 'x' + u.email)).rejects.toThrow("doesn't match")
    await expect(del(await newUser('staff'))).rejects.toThrow('staff account')
    const me = await newUser('admin')
    await expect(del(me, me.email, me)).rejects.toThrow('your own account')
    expect(await exists(u.id)).toBeTruthy()
  })

  it('refuses while Stripe is billing them or an order is waiting to ship', async () => {
    const u = await newUser()
    await q(`INSERT INTO subscriptions (id, user_id, status) VALUES ($1,$2,'past_due')`, [`sub_${u.id}`, u.id])
    await expect(del(u)).rejects.toThrow('in Stripe first')
    await q(`UPDATE subscriptions SET status = 'canceled' WHERE user_id = $1`, [u.id])
    const o = await createOrder({ source: 'manual', email: u.email, deviceQty: 1 })
    await expect(del(u)).rejects.toThrow(`#${o.number}`)
    await q(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [o.orderId])
    await del(u)
    expect(await n('orders WHERE id = $1', [o.orderId])).toBe(1) // order history stays
  })

  it('works for a former staff member who packed orders and added firmware', async () => {
    const u = await newUser()
    const o = await createOrder({ source: 'manual', email: 'packed@example.com', deviceQty: 1 })
    const d = await provisioned()
    await q('INSERT INTO order_units (order_id, device_id, scanned_by) VALUES ($1,$2,$3)', [o.orderId, d.id, u.id])
    await q(`INSERT INTO firmware_releases (version, sha256, created_by) VALUES (9901, repeat('0',64), $1)`, [u.id])
    await del(u)
    expect(await exists(u.id)).toBeNull()
  })
})
