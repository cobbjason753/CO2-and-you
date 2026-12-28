import crypto from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { q, one, tx } from '../src/lib/db'
import { provisioned, enroll, upload } from './helpers'
import { startClaimSignup, finishClaimSignup, claimSignupStatus } from '../src/lib/claim-signup'
import { claimDevice, unassignDevice, reissueClaimCode } from '../src/lib/devices'
import { createOrder, scanUnit } from '../src/lib/orders'
import { createHouse } from '../src/lib/houses-core'
import { hashPassword, verifyPassword } from '../src/lib/crypto'

const rand = () => crypto.randomBytes(4).toString('hex')
const newEmail = () => `s${rand()}@example.com`
const start = (email: string, code: string) => startClaimSignup(email, code, rand())
const input = { name: 'Sam', password: 'correct-horse-9', room: 'Den' }
const lastMail = (email: string) => one<{ kind: string; text_body: string }>('SELECT kind, text_body FROM email_outbox WHERE to_email = $1 ORDER BY id DESC LIMIT 1', [email])
const linkToken = async (email: string) => (await lastMail(email))!.text_body.match(/\/claim\/([\w-]+)/)![1]
const userBy = (email: string) => one<{ id: string; name: string; password_hash: string | null }>('SELECT id, name, password_hash FROM users WHERE email = $1', [email])
const houseOf = async (id: string) => (await one<{ house_id: string | null }>('SELECT house_id FROM devices WHERE id = $1', [id]))!.house_id

describe('sign-up from a claim code', () => {
  it('creates nothing until the emailed link is used, then account, house and sensor; the link works once', async () => {
    const d = await provisioned()
    const email = newEmail()
    await start(` ${email.toUpperCase()} `, d.claimCode)
    expect(await userBy(email)).toBeNull()
    expect(await houseOf(d.id)).toBeNull()

    const raw = await linkToken(email)
    expect(await claimSignupStatus(raw)).toEqual({ email, name: '' })
    const r = await finishClaimSignup(raw, input)
    const u = (await userBy(email))!
    expect(u).toMatchObject({ id: r.userId, name: 'Sam' })
    expect(await verifyPassword(input.password, u.password_hash)).toBe(true)
    expect(await houseOf(d.id)).toBe(r.houseId)
    expect(await one('SELECT role FROM house_members WHERE house_id = $1 AND user_id = $2', [r.houseId, r.userId])).toEqual({ role: 'owner' })
    expect(await one('SELECT r.name FROM devices d JOIN rooms r ON r.id = d.room_id WHERE d.id = $1', [d.id])).toEqual({ name: 'Den' })

    expect(await claimSignupStatus(raw)).toBeNull()
    await expect(finishClaimSignup(raw, input)).rejects.toThrow('expired')
  })

  it('works with the code on the screen, even after the screen shows a newer one', async () => {
    const d = await provisioned()
    await enroll(d)
    const code = (await upload(d, [])).body.claim_code as string
    const email = newEmail()
    await start(email, code)
    await q(`UPDATE screen_codes SET created_at = now() - interval '23 hours' WHERE device_id = $1`, [d.id])
    expect((await upload(d, [])).body.claim_code).not.toBe(code)
    const r = await finishClaimSignup(await linkToken(email), input)
    expect(await houseOf(d.id)).toBe(r.houseId)
  })

  it('sends no email for a wrong code or a unit that failed its test, and limits guesses', async () => {
    const email = newEmail()
    await expect(start(email, 'AAAA-BBBB-CCCC')).rejects.toThrow("didn't match")
    await expect(start(email, (await provisioned({ test: 'fail' })).claimCode)).rejects.toThrow('support')
    await expect(start('nope', (await provisioned()).claimCode)).rejects.toThrow('valid email')
    expect(await lastMail(email)).toBeNull()
    const ip = rand()
    for (let i = 0; i < 20; i++) await expect(startClaimSignup(email, 'AAAA-BBBB-CCCC', ip)).rejects.toThrow("didn't match")
    await expect(startClaimSignup(email, 'AAAA-BBBB-CCCC', ip)).rejects.toThrow('Too many')
  })

  it('points an existing account to sign-in with the same reply, and never changes its password', async () => {
    const d = await provisioned()
    const email = newEmail()
    const fresh = newEmail()
    await start(email, d.claimCode)
    const raw = await linkToken(email)
    const pw = await hashPassword('original-pass-1')
    await q('INSERT INTO users (email, password_hash) VALUES ($1,$2)', [email, pw]) // signed up another way meanwhile
    await expect(finishClaimSignup(raw, input)).rejects.toThrow('already have an account')
    expect((await userBy(email))!.password_hash).toBe(pw)
    expect(await houseOf(d.id)).toBeNull()

    const a = await start(email, d.claimCode)
    expect(await lastMail(email)).toMatchObject({ kind: 'claim_signin' })
    expect(a.replace(email, '')).toBe((await start(fresh, d.claimCode)).replace(fresh, ''))
  })

  it('activates a pending account from an order and uses its house', async () => {
    const email = newEmail()
    await createOrder({ source: 'manual', email, name: 'Pat', deviceQty: 1 })
    const pending = (await userBy(email))!
    const { house_id } = (await one<{ house_id: string }>('SELECT house_id FROM house_members WHERE user_id = $1', [pending.id]))!
    const d = await provisioned()
    await start(email, d.claimCode)
    const r = await finishClaimSignup(await linkToken(email), { ...input, name: '' })
    expect(r).toMatchObject({ userId: pending.id, houseId: house_id })
    expect((await userBy(email))!.name).toBe('Pat')
  })

  it('a sensor already in a house: helps its owner in, tells others nothing', async () => {
    const email = newEmail()
    const stranger = newEmail()
    const staff = (await one<{ id: string }>(`INSERT INTO users (email, role) VALUES ($1,'staff') RETURNING id`, [newEmail()]))!
    const order = await createOrder({ source: 'manual', email, deviceQty: 1 })
    const d = await provisioned()
    expect((await scanUnit(order.orderId, d.id, staff.id)).ok).toBe(true)
    const a = await start(email, d.claimCode)
    const b = await start(stranger, d.claimCode)
    expect(a.replace(email, '')).toBe(b.replace(stranger, ''))
    expect((await lastMail(email))!.text_body).toContain('/set-password/')
    expect(await lastMail(stranger)).toBeNull()
  })

  it('a link stops working once someone else has had the sensor or the label was reissued', async () => {
    const d = await provisioned()
    const email = newEmail()
    await start(email, d.claimCode)
    const raw = await linkToken(email)
    const o = (await one<{ id: string }>('INSERT INTO users (email) VALUES ($1) RETURNING id', [newEmail()]))!
    const house = await tx((c) => createHouse(c, o.id))
    expect((await claimDevice(o.id, house, d.claimCode, '')).ok).toBe(true)
    await expect(finishClaimSignup(raw, input)).rejects.toThrow('added to a house')
    expect(await userBy(email)).toBeNull()
    await tx((c) => unassignDevice(c, d.id))
    await expect(finishClaimSignup(raw, input)).rejects.toThrow('added to a house')

    const d2 = await provisioned()
    await start(email, d2.claimCode)
    await tx((c) => reissueClaimCode(c, d2.id))
    await expect(finishClaimSignup(await linkToken(email), input)).rejects.toThrow()
  })
})
