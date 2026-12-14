import { describe, it, expect } from 'vitest'
import { q } from '../src/lib/db'
import { claimHousekeeping } from '../src/lib/housekeeping'

describe('housekeeping claim', () => {
  it('runs once per half-hour window, however many devices upload', async () => {
    await q(`DELETE FROM rate_limits WHERE key = 'housekeeping'`)
    const first = await Promise.all([claimHousekeeping(), claimHousekeeping(), claimHousekeeping()])
    expect(first.filter(Boolean)).toHaveLength(1)
    expect(await claimHousekeeping()).toBe(false)
    // 25 minutes later (the next window) it can run again
    await q(`UPDATE rate_limits SET window_start = now() - interval '25 minutes' WHERE key = 'housekeeping'`)
    expect(await claimHousekeeping()).toBe(true)
    expect(await claimHousekeeping()).toBe(false)
  })
})
