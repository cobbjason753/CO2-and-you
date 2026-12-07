import crypto from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { q, one } from '../src/lib/db'
import { applyEmailChange, assertEmailAvailable } from '../src/lib/email-change'

const newUser = async () => {
  const email = `u${crypto.randomBytes(4).toString('hex')}@example.com`
  const u = await one<{ id: string; email: string }>('INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id, email', [email, 'Test'])
  return u!
}

describe('email change', () => {
  it('refuses invalid, unchanged and taken addresses', async () => {
    const a = await newUser()
    const b = await newUser()
    await expect(assertEmailAvailable(a.id, 'not-an-email')).rejects.toThrow('valid email')
    await expect(assertEmailAvailable(a.id, a.email)).rejects.toThrow('already your email')
    await expect(assertEmailAvailable(a.id, b.email)).rejects.toThrow('another account')
    await expect(applyEmailChange(a.id, b.email, a, { via: 'customer' })).rejects.toThrow('another account')
  })

  it('changes the email, uses up pending links, audits and notifies the old address', async () => {
    const u = await newUser()
    await q(`INSERT INTO tokens (id_hash, kind, user_id, email, expires_at) VALUES ($1,'change_email',$2,'x@example.com', now() + interval '1 day')`, [`h-${u.id}-1`, u.id])
    await q(`INSERT INTO tokens (id_hash, kind, user_id, expires_at) VALUES ($1,'reset_password',$2, now() + interval '1 day')`, [`h-${u.id}-2`, u.id])
    const to = `new-${u.email}`
    const old = await applyEmailChange(u.id, to, u, { via: 'customer', tokenHash: `h-${u.id}-1` })
    expect(old).toBe(u.email)
    expect((await one<{ email: string }>('SELECT email FROM users WHERE id = $1', [u.id]))!.email).toBe(to)
    expect((await one<{ n: number }>('SELECT count(*)::int AS n FROM tokens WHERE user_id = $1 AND used_at IS NULL', [u.id]))!.n).toBe(0)
    const a = await one<{ details: any }>(`SELECT details FROM audit_log WHERE action = 'user.change_email' AND target_id = $1`, [u.id])
    expect(a!.details).toMatchObject({ from: u.email, to, via: 'customer' })
    expect(await one(`SELECT 1 FROM email_outbox WHERE to_email = $1 AND kind = 'email_changed'`, [u.email])).toBeTruthy()
  })
})
