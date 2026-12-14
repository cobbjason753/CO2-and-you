import 'server-only'
import { q, one } from '@/lib/db'
import { env } from '@/lib/env'

/**
 * Outdoor conditions for a house, by its ZIP code.
 *  - Weather: National Weather Service observations from the station nearest the ZIP centroid.
 *    NWS keeps only about 7 days, so we store hourly values as we go.
 *  - Air quality: EPA AirNow hourly AQI (PM2.5 and ozone) from monitors near the ZIP. Needs AIRNOW_API_KEY.
 * Both are cached per ZIP in outdoor_readings and refreshed at most every 30 minutes.
 */

const NWS = 'https://api.weather.gov'
const AIRNOW = 'https://www.airnowapi.org'
const REFRESH_MS = 30 * 60_000
const HISTORY_DAYS = 7
const HOUR = 3600_000

export type OutdoorPoint = { t: number; temp_c: number | null; dew_c: number | null; humidity: number | null; aqi: number | null }

export const normalizeZip = (s: string) => s.trim().match(/^(\d{5})(?:-?\d{4})?$/)?.[1] ?? null

let centroids: Record<string, [number, number]> | null = null
/** Centre of a US ZIP code area (Census ZCTA), or null if we don't know it. */
export async function zipPoint(zip: string): Promise<{ lat: number; lon: number } | null> {
  centroids ??= (await import('./data/zip-centroids.json')).default as unknown as Record<string, [number, number]>
  const p = centroids[zip]
  return p ? { lat: p[0], lon: p[1] } : null
}

/** The house's ZIP, taking it from its latest order's shipping address if it has none yet. */
export async function houseZip(houseId: string): Promise<string | null> {
  const h = await one<{ zip: string | null }>('SELECT zip FROM houses WHERE id = $1', [houseId])
  if (h?.zip) return h.zip
  const o = await one<{ zip: string }>(
    `SELECT substring(ship_to->>'postal_code' from '^\\d{5}') AS zip FROM orders
      WHERE house_id = $1 AND ship_to->>'postal_code' ~ '^\\d{5}' AND coalesce(ship_to->>'country', 'US') = 'US'
      ORDER BY created_at DESC LIMIT 1`,
    [houseId],
  )
  if (!o?.zip) return null
  await q('UPDATE houses SET zip = $2 WHERE id = $1 AND zip IS NULL', [houseId, o.zip])
  return o.zip
}

async function getJson(url: string, timeoutMs = 8000): Promise<any> {
  const r = await fetch(url, {
    headers: { 'User-Agent': `CobSci (${env.appUrl()})`, Accept: 'application/geo+json, application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  })
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`)
  return r.json()
}

type Area = {
  zip: string
  lat: number
  lon: number
  nws_station: string | null
  nws_forecast: string | null
  weather_fetched_at: Date | null
  aqi_fetched_at: Date | null
  forecast_fetched_at: Date | null
}

/** Nearest observation station and the forecast URL for the area (one NWS lookup, then stored). */
async function nwsPoint(a: Area): Promise<{ station: string; forecast: string | null }> {
  if (a.nws_station && a.nws_forecast) return { station: a.nws_station, forecast: a.nws_forecast }
  const pt = await getJson(`${NWS}/points/${a.lat.toFixed(4)},${a.lon.toFixed(4)}`)
  let station = a.nws_station
  if (!station) {
    const st = await getJson(pt.properties.observationStations)
    station = st.features?.[0]?.properties?.stationIdentifier ?? null
    if (!station) throw new Error(`no NWS station near ${a.zip}`)
  }
  const forecast: string | null = pt.properties?.forecast ?? null
  await q('UPDATE outdoor_areas SET nws_station = $2, nws_forecast = $3 WHERE zip = $1', [a.zip, station, forecast])
  a.nws_station = station
  a.nws_forecast = forecast
  return { station: station!, forecast }
}

/** The next overnight period of an NWS forecast: its low in °C and when it starts. Exported for tests. */
export function tonightLow(periods: any[]): { lowC: number; start: Date } | null {
  const p = periods.find((x) => x && x.isDaytime === false && typeof x.temperature === 'number')
  if (!p) return null
  const v = typeof p.temperature === 'number' ? p.temperature : p.temperature?.value
  const lowC = p.temperatureUnit === 'F' ? ((v - 32) * 5) / 9 : v
  return { lowC: Math.round(lowC * 10) / 10, start: new Date(p.startTime) }
}

async function refreshForecast(a: Area, now: number) {
  const { forecast } = await nwsPoint(a)
  if (!forecast) return 0
  const f = await getJson(forecast)
  const t = tonightLow(f.properties?.periods ?? [])
  await q('UPDATE outdoor_areas SET tonight_low_c = $2, tonight_start = $3, forecast_fetched_at = $4 WHERE zip = $1', [
    a.zip,
    t?.lowC ?? null,
    t?.start ?? null,
    new Date(now),
  ])
  return t ? 1 : 0
}

async function area(zip: string): Promise<Area | null> {
  const row = await one<Area>('SELECT * FROM outdoor_areas WHERE zip = $1', [zip])
  if (row) return row
  const p = await zipPoint(zip)
  if (!p) return null
  return one<Area>(
    'INSERT INTO outdoor_areas (zip, lat, lon) VALUES ($1,$2,$3) ON CONFLICT (zip) DO UPDATE SET zip = EXCLUDED.zip RETURNING *',
    [zip, p.lat, p.lon],
  )
}

const hourStart = (ms: number) => Math.floor(ms / HOUR) * HOUR
const stale = (d: Date | null, now: number, maxAge: number) => !d || now - d.getTime() > maxAge

/** Average NWS observations into hourly values. Exported for tests. */
export function hourlyWeather(features: any[]): { t: number; temp_c: number | null; dew_c: number | null; humidity: number | null }[] {
  const by = new Map<number, { temp: number[]; dew: number[]; rh: number[] }>()
  for (const f of features) {
    const p = f?.properties
    const ts = Date.parse(p?.timestamp)
    if (!Number.isFinite(ts)) continue
    const h = hourStart(ts)
    const b = by.get(h) ?? { temp: [], dew: [], rh: [] }
    by.set(h, b)
    if (typeof p.temperature?.value === 'number') b.temp.push(p.temperature.value)
    if (typeof p.dewpoint?.value === 'number') b.dew.push(p.dewpoint.value)
    if (typeof p.relativeHumidity?.value === 'number') b.rh.push(p.relativeHumidity.value)
  }
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null)
  return [...by].map(([t, b]) => ({ t, temp_c: avg(b.temp), dew_c: avg(b.dew), humidity: avg(b.rh) })).filter((r) => r.temp_c != null || r.dew_c != null)
}

/**
 * One AQI per hour from AirNow monitor data: for each pollutant the nearest monitor reporting that hour,
 * then the highest of the pollutants (that's how the overall AQI is defined). Exported for tests.
 */
export function hourlyAqi(rows: any[], lat: number, lon: number): { t: number; aqi: number; param: string }[] {
  const best = new Map<string, { d: number; aqi: number; param: string; t: number }>()
  for (const r of rows) {
    const aqi = Number(r?.AQI)
    if (!Number.isFinite(aqi) || aqi < 0) continue
    const t = Date.parse(`${r.UTC}:00Z`)
    if (!Number.isFinite(t)) continue
    const d = (Number(r.Latitude) - lat) ** 2 + ((Number(r.Longitude) - lon) * Math.cos((lat * Math.PI) / 180)) ** 2
    const key = `${t}|${r.Parameter}`
    const cur = best.get(key)
    if (!cur || d < cur.d) best.set(key, { d, aqi, param: String(r.Parameter), t })
  }
  const byHour = new Map<number, { aqi: number; param: string }>()
  for (const v of best.values()) {
    const cur = byHour.get(v.t)
    if (!cur || v.aqi > cur.aqi) byHour.set(v.t, { aqi: v.aqi, param: v.param })
  }
  return [...byHour].map(([t, v]) => ({ t, ...v }))
}

async function refreshWeather(a: Area, now: number) {
  const { station } = await nwsPoint(a)
  const since = Math.max(now - HISTORY_DAYS * 86400_000, (a.weather_fetched_at?.getTime() ?? 0) - 2 * HOUR)
  const obs = await getJson(`${NWS}/stations/${station}/observations?start=${new Date(since).toISOString().replace(/\.\d+Z$/, 'Z')}`)
  const rows = hourlyWeather(obs.features ?? [])
  if (rows.length)
    await q(
      `INSERT INTO outdoor_readings (zip, t, temp_c, dew_c, humidity)
       SELECT $1, to_timestamp(t / 1000.0), temp_c, dew_c, humidity
         FROM jsonb_to_recordset($2::jsonb) AS x(t bigint, temp_c real, dew_c real, humidity real)
       ON CONFLICT (zip, t) DO UPDATE SET temp_c = EXCLUDED.temp_c, dew_c = EXCLUDED.dew_c, humidity = EXCLUDED.humidity`,
      [a.zip, JSON.stringify(rows)],
    )
  await q('UPDATE outdoor_areas SET weather_fetched_at = $2 WHERE zip = $1', [a.zip, new Date(now)])
  return rows.length
}

async function refreshAqi(a: Area, now: number) {
  const key = env.airnowKey()
  if (!key) return 0
  const since = Math.max(now - HISTORY_DAYS * 86400_000, (a.aqi_fetched_at?.getTime() ?? 0) - 3 * HOUR)
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 13) // YYYY-MM-DDTHH, UTC
  const box = 0.3 // degrees each way, about 20 miles
  const url =
    `${AIRNOW}/aq/data/?startDate=${fmt(since)}&endDate=${fmt(now)}&parameters=OZONE,PM25` +
    `&BBOX=${(a.lon - box).toFixed(3)},${(a.lat - box).toFixed(3)},${(a.lon + box).toFixed(3)},${(a.lat + box).toFixed(3)}` +
    `&dataType=A&format=application/json&verbose=0&monitorType=0&includerawconcentrations=0&API_KEY=${encodeURIComponent(key)}`
  const data = await getJson(url, 15000)
  const rows = hourlyAqi(Array.isArray(data) ? data : [], a.lat, a.lon)
  if (rows.length)
    await q(
      `INSERT INTO outdoor_readings (zip, t, aqi, aqi_param)
       SELECT $1, to_timestamp(t / 1000.0), aqi, param
         FROM jsonb_to_recordset($2::jsonb) AS x(t bigint, aqi smallint, param text)
       ON CONFLICT (zip, t) DO UPDATE SET aqi = EXCLUDED.aqi, aqi_param = EXCLUDED.aqi_param`,
      [a.zip, JSON.stringify(rows)],
    )
  await q('UPDATE outdoor_areas SET aqi_fetched_at = $2 WHERE zip = $1', [a.zip, new Date(now)])
  return rows.length
}

/** Fetch anything new for this ZIP if what we have is older than `maxAge` (default 30 minutes). Never throws. */
export async function refreshOutdoor(zip: string, maxAge = REFRESH_MS, now = Date.now()): Promise<{ weather: number; aqi: number }> {
  const out = { weather: 0, aqi: 0 }
  try {
    const a = await area(zip)
    if (!a) return out
    // Weather first: it stores the NWS lookup the forecast needs.
    const [w, aq] = await Promise.allSettled([
      stale(a.weather_fetched_at, now, maxAge) ? refreshWeather(a, now) : Promise.resolve(0),
      stale(a.aqi_fetched_at, now, maxAge) ? refreshAqi(a, now) : Promise.resolve(0),
    ])
    if (stale(a.forecast_fetched_at, now, Math.max(maxAge, 3 * HOUR)))
      await refreshForecast(a, now).catch((e) => console.error('outdoor forecast', zip, e))
    if (w.status === 'fulfilled') out.weather = w.value
    else console.error('outdoor weather', zip, w.reason)
    if (aq.status === 'fulfilled') out.aqi = aq.value
    else console.error('outdoor aqi', zip, aq.reason)
  } catch (e) {
    console.error('outdoor refresh', zip, e)
  }
  return out
}

/** Refresh, but give up waiting after `ms` so a slow weather service doesn't hold up the page. */
export async function refreshOutdoorWithin(zip: string, ms: number) {
  await Promise.race([refreshOutdoor(zip), new Promise((r) => setTimeout(r, ms))])
}

/**
 * For housekeeping (every 30 min): keep every house's area filled in even if nobody opens History (NWS only
 * keeps a week) and current enough for outdoor AQI alerts. Each area at most hourly: one AirNow request
 * per ZIP an hour, inside AirNow's 500 an hour up to a few hundred ZIP codes.
 */
export async function refreshAllOutdoor(budgetMs = 30_000, batch = 4) {
  const stop = Date.now() + budgetMs
  // Least recently refreshed first, so areas take turns if there are more than fit in one run.
  const zips = await q<{ zip: string }>(
    `SELECT h.zip FROM houses h LEFT JOIN outdoor_areas a ON a.zip = h.zip
      WHERE h.zip IS NOT NULL GROUP BY h.zip, a.weather_fetched_at ORDER BY a.weather_fetched_at NULLS FIRST LIMIT 500`,
  )
  let n = 0
  for (let i = 0; i < zips.length && Date.now() < stop; i += batch) {
    await Promise.all(zips.slice(i, i + batch).map((z) => refreshOutdoor(z.zip, HOUR - 5 * 60_000)))
    n += zips.slice(i, i + batch).length
  }
  return n
}

export async function outdoorSeries(zip: string, from: Date, to: Date): Promise<OutdoorPoint[]> {
  const rows = await q<{ t: Date; temp_c: number | null; dew_c: number | null; humidity: number | null; aqi: number | null }>(
    'SELECT t, temp_c, dew_c, humidity, aqi FROM outdoor_readings WHERE zip = $1 AND t >= $2 AND t < $3 ORDER BY t',
    [zip, from, to],
  )
  return rows.map((r) => ({ ...r, t: r.t.getTime() }))
}

/** Latest outdoor values within the last 3 hours (each field may come from a different hour). */
export async function outdoorNow(zip: string) {
  return one<{ temp_c: number | null; humidity: number | null; aqi: number | null; t: Date | null }>(
    `SELECT (array_agg(temp_c ORDER BY t DESC) FILTER (WHERE temp_c IS NOT NULL))[1] AS temp_c,
            (array_agg(humidity ORDER BY t DESC) FILTER (WHERE humidity IS NOT NULL AND temp_c IS NOT NULL))[1] AS humidity,
            (array_agg(aqi ORDER BY t DESC) FILTER (WHERE aqi IS NOT NULL))[1] AS aqi,
            max(t) AS t
       FROM outdoor_readings WHERE zip = $1 AND t > now() - interval '3 hours'`,
    [zip],
  )
}

export { AQI_BANDS, aqiBand } from './outdoor-advice'
