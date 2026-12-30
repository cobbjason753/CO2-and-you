import { describe, it, expect } from 'vitest'
import { q, one, tx } from '../src/lib/db'
import { claimCodeStatus, howUnclaimed, type UnclaimedDevice } from '../src/lib/claim-status'
import { fleetHealth } from '../src/lib/metrics'
import { handleEnroll } from '../src/lib/ingest'
import { assignDevice, unassignDevice } from '../src/lib/devices'
import { createHouse } from '../src/lib/houses-core'
import { audit } from '../src/lib/audit'
import { provisioned, enroll, upload } from './helpers'

const good: UnclaimedDevice = { status: 'in_stock', test_result: 'pass', has_secret: true, fw_version: 15, screen: 'epd-250x122', last_seen_at: new Date(), ingest_errors: 0, last_error: null }

describe('why an unclaimed sensor shows no claim code', () => {
  it.each([
    [{ status: 'returned' }, 'Restock'],
    [{ test_result: 'fail' }, 'factory test'],
    [{ has_secret: false }, 'Waiting for it to enroll'],
    [{ ingest_errors: 3, last_error: 'enroll with a different secret' }, 'reset its secret'],
    [{ ingest_errors: 3, last_error: 'clock skew' }, 'clock skew'],
    [{ screen: 'oled-128x64' }, 'label'],
    [{ fw_version: 12, screen: null }, 'has v12'],
    [{ last_seen_at: new Date(Date.now() - 2 * 3600_000) }, 'Offline'],
  ])('%j', (change, text) => {
    const s = claimCodeStatus({ ...good, ...change })
    expect(s.showing).toBe(false)
    expect(s.text).toContain(text)
  })

  it('agrees with the server on a real unit, and lists it even when every upload is refused', async () => {
    const d = await provisioned()
    await enroll(d)
    await q('UPDATE devices SET display_on = false WHERE id = $1', [d.id])
    const r = (await upload(d, [], { fw: 15, screen: 'epd-250x122' })).body
    expect(r.claim_code).toHaveLength(8)
    expect(r.display).toBe(true)
    const row = async () => (await fleetHealth()).unclaimed.find((u: any) => u.id === d.id)
    expect(claimCodeStatus(await row())).toEqual({ showing: true, text: 'Showing its claim code' })

    await q(`UPDATE devices SET last_seen_at = now() - interval '30 days' WHERE id = $1`, [d.id])
    expect(await row()).toBeUndefined()
    await handleEnroll(JSON.stringify({ device_id: d.id, secret: 'cd'.repeat(32), fw: 15 }), '')
    expect(claimCodeStatus(await row()).text).toContain('reset its secret')
  })
})

describe('how a sensor became unclaimed', () => {
  it('names the event that took it out of its last house', async () => {
    const u = (await one<{ id: string }>(`INSERT INTO users (email) VALUES (gen_random_uuid() || '@example.com') RETURNING id`))!
    const house = await tx((c) => createHouse(c, u.id))
    const d = await provisioned()
    await enroll(d)
    await upload(d, [])
    const how = async () => howUnclaimed((await fleetHealth()).unclaimed.find((x: any) => x.id === d.id))
    expect(await how()).toMatch(/^Never in a house\. Registered \w{3} \d/)

    const release = async (assigned: 'packing' | 'claim' | 'staff', action?: string, details = {}) => {
      await tx((c) => assignDevice(c, d.id, house, assigned))
      await tx(async (c) => {
        await unassignDevice(c, d.id)
        if (action) await audit(null, action, action.startsWith('user') ? { type: 'user', id: u.id } : { type: 'device', id: d.id }, details, '', c)
      })
      await audit(null, 'device.restock', { type: 'device', id: d.id }) // later entries don't matter
      return how()
    }
    expect(await release('claim', 'device.returned')).toMatch(/^Marked returned \w{3} \d/)
    expect(await release('claim', 'device.remove_by_customer')).toMatch(/^Removed by its owner/)
    expect(await release('claim', 'user.deleted_self', { houses_deleted: [house] })).toMatch(/^Owner deleted their account/)
    expect(await release('claim', 'user.deleted_by_admin', { houses_deleted: [house] })).toMatch(/^Owner's account deleted by an admin/)
    expect(await release('claim', 'user.deleted_self', { houses_deleted: ['HOTHER'] })).toMatch(/^Removed from its house/)
    expect(await release('packing')).toMatch(/^Taken off its order/)
  })
})
