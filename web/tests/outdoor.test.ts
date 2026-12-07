import { describe, it, expect } from 'vitest'
import { q, one } from '../src/lib/db'
import { hourlyWeather, hourlyAqi, normalizeZip, zipPoint, houseZip, aqiBand } from '../src/lib/outdoor'

const obs = (ts: string, temp: number | null, dew: number | null, rh: number | null = null) => ({
  properties: { timestamp: ts, temperature: { value: temp }, dewpoint: { value: dew }, relativeHumidity: { value: rh } },
})

describe('outdoor data', () => {
  it('normalizes and locates ZIP codes', async () => {
    expect(normalizeZip(' 10001 ')).toBe('10001')
    expect(normalizeZip('10001-1234')).toBe('10001')
    expect(normalizeZip('1000')).toBeNull()
    expect(normalizeZip('SW1A 1AA')).toBeNull()
    const p = await zipPoint('10001')
    expect(p!.lat).toBeCloseTo(40.75, 1)
    expect(p!.lon).toBeCloseTo(-74.0, 1)
    expect(await zipPoint('00000')).toBeNull()
  })

  it('averages NWS observations per hour and skips missing values', () => {
    const rows = hourlyWeather([
      obs('2026-12-07T01:51:00+00:00', 10.6, 6.7, 77),
      obs('2026-12-07T01:10:00+00:00', 11.0, null, null),
      obs('2026-12-07T02:51:00+00:00', null, null),
      { properties: { timestamp: 'bad' } },
    ])
    expect(rows).toEqual([{ t: Date.parse('2026-12-07T01:00:00Z'), temp_c: 10.8, dew_c: 6.7, humidity: 77 }])
  })

  it('takes the nearest monitor per pollutant, then the worst pollutant per hour', () => {
    const t = '2026-12-07T00:00'
    const rows = hourlyAqi(
      [
        { Latitude: 40.75, Longitude: -74.0, UTC: t, Parameter: 'PM2.5', AQI: 31 },
        { Latitude: 41.5, Longitude: -74.0, UTC: t, Parameter: 'PM2.5', AQI: 90 }, // farther away
        { Latitude: 40.8, Longitude: -74.0, UTC: t, Parameter: 'OZONE', AQI: 44 },
        { Latitude: 40.75, Longitude: -74.0, UTC: '2026-12-07T01:00', Parameter: 'PM2.5', AQI: -999 }, // missing
      ],
      40.75,
      -74.0,
    )
    expect(rows).toEqual([{ t: Date.parse('2026-12-07T00:00:00Z'), aqi: 44, param: 'OZONE' }])
  })

  it('bands AQI values', () => {
    expect(aqiBand(0).label).toBe('Good')
    expect(aqiBand(101).label).toBe('Unhealthy for sensitive groups')
    expect(aqiBand(400).label).toBe('Hazardous')
  })

  it("takes a house's ZIP from its latest order", async () => {
    const id = 'H' + Math.random().toString(36).slice(2, 10)
    await q('INSERT INTO houses (id) VALUES ($1)', [id])
    expect(await houseZip(id)).toBeNull()
    await q(
      `INSERT INTO orders (source, email, house_id, device_qty, ship_to) VALUES ('manual','a@example.com',$1,1,$2)`,
      [id, JSON.stringify({ postal_code: '02139-4307', country: 'US' })],
    )
    expect(await houseZip(id)).toBe('02139')
    expect((await one<{ zip: string }>('SELECT zip FROM houses WHERE id = $1', [id]))!.zip).toBe('02139')
  })
})
