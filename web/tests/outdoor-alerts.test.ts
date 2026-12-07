import crypto from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { q, one, pool } from '../src/lib/db'
import { createHouse } from '../src/lib/houses-core'
import { checkOutdoorAqi, checkCondensation, evaluateCo2 } from '../src/lib/alerts'
import { ventilationAdvice, condensationRisk, dryingAdvice, windowSurfaceC } from '../src/lib/outdoor-advice'
import { tonightLow } from '../src/lib/outdoor'

describe('outdoor advice', () => {
  it('only recommends opening windows when the outdoor air is fine', () => {
    expect(ventilationAdvice({ aqi: 160, temp_c: 20 }, 'F')).toMatch(/unhealthy.*keep windows closed/)
    expect(ventilationAdvice({ aqi: 120, temp_c: 20 }, 'F')).toMatch(/sensitive groups.*briefly/)
    expect(ventilationAdvice({ aqi: 20, temp_c: -12 }, 'F')).toMatch(/It's 10°F outside.*5–10 minutes.*heat/)
    expect(ventilationAdvice({ aqi: 20, temp_c: 18 }, 'C')).toMatch(/18°C.*good \(AQI 20\).*fine time/)
    expect(ventilationAdvice(null, 'F')).toMatch(/^Opening a window/)
  })

  it('estimates window temperature and condensation', () => {
    expect(windowSurfaceC(20, 0)).toBeCloseTo(11)
    expect(condensationRisk(20, 12, 0).risk).toBe(true) // 12 °C dew point vs ~11 °C glass
    expect(condensationRisk(20, 8, 0).risk).toBe(false)
    expect(condensationRisk(20, 19, 18).risk).toBe(false) // not cold outside
  })

  it('says whether airing out dries the home', () => {
    expect(dryingAdvice(10, 4, 55).tone).toBe('good')
    expect(dryingAdvice(10, 15, 60).text).toMatch(/would add moisture/)
    expect(dryingAdvice(5, 2, 25).text).toMatch(/dry \(25%\)/)
    expect(dryingAdvice(8, 8.5, 45).text).toMatch(/about the same/)
  })

  it('reads the overnight low from an NWS forecast', () => {
    const t = tonightLow([
      { isDaytime: true, temperature: 50, temperatureUnit: 'F', startTime: '2026-12-07T06:00:00-05:00' },
      { isDaytime: false, temperature: 23, temperatureUnit: 'F', startTime: '2026-12-07T18:00:00-05:00' },
    ])
    expect(t!.lowC).toBeCloseTo(-5, 0)
    expect(t!.start.toISOString()).toBe('2026-12-07T23:00:00.000Z')
    expect(tonightLow([])).toBeNull()
  })
})

async function setup(zip: string, tz = 'America/New_York') {
  const email = `o${crypto.randomBytes(4).toString('hex')}@example.com`
  const u = await one<{ id: string }>(`INSERT INTO users (email, password_hash, temp_unit) VALUES ($1,'x','F') RETURNING id`, [email])
  const houseId = await createHouse(pool(), u!.id, 'Elm St', tz)
  await q('UPDATE houses SET zip = $2 WHERE id = $1', [houseId, zip])
  await q('INSERT INTO outdoor_areas (zip, lat, lon) VALUES ($1, 40, -74) ON CONFLICT DO NOTHING', [zip])
  return { houseId, email }
}
const mails = (to: string) => q<{ subject: string; text_body: string }>(`SELECT subject, text_body FROM email_outbox WHERE to_email = $1 AND kind = 'alert' ORDER BY id`, [to])
const setAqi = (zip: string, aqi: number, ago = 0) =>
  q(
    `INSERT INTO outdoor_readings (zip, t, aqi, aqi_param) VALUES ($1, date_trunc('hour', now()) - make_interval(hours => $3), $2, 'PM2.5')
     ON CONFLICT (zip, t) DO UPDATE SET aqi = EXCLUDED.aqi`,
    [zip, aqi, ago],
  )

describe('outdoor air quality alert', () => {
  it('warns once when AQI crosses the level, then sends an all-clear', async () => {
    const { houseId, email } = await setup('90001')
    await setAqi('90001', 80)
    await checkOutdoorAqi(pool())
    expect(await mails(email)).toHaveLength(0)
    await setAqi('90001', 165)
    await checkOutdoorAqi(pool())
    await checkOutdoorAqi(pool()) // no repeat
    let m = await mails(email)
    expect(m).toHaveLength(1)
    expect(m[0].subject).toBe('Outdoor air is unhealthy near you')
    expect(m[0].text_body).toMatch(/Keep windows and doors closed/)
    await setAqi('90001', 95) // within hysteresis of 101: still open
    await checkOutdoorAqi(pool())
    expect(await mails(email)).toHaveLength(1)
    await setAqi('90001', 60)
    await checkOutdoorAqi(pool())
    m = await mails(email)
    expect(m).toHaveLength(2)
    expect(m[1].subject).toBe('Outdoor air has improved')
    const ev = await one<{ value: number; resolved_at: Date }>(`SELECT value, resolved_at FROM alert_events WHERE house_id = $1 AND kind = 'aqi'`, [houseId])
    expect(ev!.value).toBe(165)
    expect(ev!.resolved_at).not.toBeNull()
  })

  it('respects the house setting', async () => {
    const { houseId, email } = await setup('90002')
    await q(`UPDATE alert_rules SET enabled = false WHERE house_id = $1 AND kind = 'aqi'`, [houseId])
    await setAqi('90002', 200)
    await checkOutdoorAqi(pool())
    expect(await mails(email)).toHaveLength(0)
  })

  it('tells people not to open windows when CO2 is high during smoke', async () => {
    const { houseId, email } = await setup('90003')
    await setAqi('90003', 170)
    await evaluateCo2(pool(), houseId, 'esp32-SMOKE' + crypto.randomBytes(2).toString('hex'), null, 1500)
    const m = await mails(email)
    expect(m[0].subject).toMatch(/CO2 is high/)
    expect(m[0].text_body).toMatch(/AQI 170\), so keep windows closed/)
  })
})

describe('condensation alert', () => {
  it('warns in the evening when tonight is cold enough, once per night', async () => {
    const { houseId, email } = await setup('90004', 'UTC')
    await q(`UPDATE outdoor_areas SET tonight_low_c = -6, forecast_fetched_at = now() WHERE zip = '90004'`)
    const room = await one<{ id: string }>(`INSERT INTO rooms (house_id, name) VALUES ($1, 'Bedroom') RETURNING id`, [houseId])
    await q(
      `INSERT INTO devices (id, claim_code_hash, claim_code_hint, test_result, status, house_id, room_id, last_reading_at, last_temp_c, last_humidity)
       VALUES ($1,'x','XXXX','pass','assigned',$2,$3, now(), 20, 55)`,
      ['esp32-COND' + crypto.randomBytes(2).toString('hex'), houseId, room!.id],
    )
    const noon = new Date(); noon.setUTCHours(12)
    const evening = new Date(); evening.setUTCHours(18)
    await checkCondensation(pool(), noon)
    expect(await mails(email)).toHaveLength(0) // only 4–9 pm local
    await checkCondensation(pool(), evening)
    await checkCondensation(pool(), evening)
    const m = await mails(email)
    expect(m).toHaveLength(1)
    expect(m[0].subject).toBe('Condensation likely on windows tonight')
    // 20 °C, 55% → dew point ~10.7 °C; window at -6 °C low ≈ 8.3 °C (47 °F)
    expect(m[0].text_body).toMatch(/low near 21°F.*about 47°F.*Bedroom is 51°F/s)
  })
})
