import { q, one, type Db } from './db'
import { sendEmail } from './email'
import { pushToUsers } from './push'
import { env } from './env'
import { dewPointC } from './humidity'
import { ventilationAdvice, condensationRisk, tempTxt, aqiBand, type TempUnit } from './outdoor-advice'

const HYSTERESIS_PPM = 100 // close a CO2 alert once it drops this far below the threshold
const RENOTIFY_HOURS = 6 // at most one email per device and alert type in this window

/** Threshold that applies to a room: its own rule if set, else the house rule. */
async function ruleFor(c: Db, houseId: string, roomId: string | null, kind: 'co2' | 'offline') {
  return one<{ threshold: number; enabled: boolean }>(
    `SELECT threshold, enabled FROM alert_rules
      WHERE house_id = $1 AND kind = $2 AND (room_id = $3 OR room_id IS NULL)
      ORDER BY room_id NULLS LAST LIMIT 1`,
    [houseId, kind, roomId],
    c,
  )
}

async function roomName(c: Db, roomId: string | null) {
  if (!roomId) return 'Unnamed device'
  return (await one<{ name: string }>('SELECT name FROM rooms WHERE id = $1', [roomId], c))?.name ?? 'Unnamed device'
}

type Member = { id: string; email: string; temp_unit: TempUnit }
/** Text that may depend on the reader's °F/°C setting. */
type Text = string | ((m: Member) => string)
const txt = (t: Text, m: Member) => (typeof t === 'function' ? t(m) : t)

const ALERT_URL: Record<string, string> = { co2: '/app', offline: '/app/devices', aqi: '/app/history?metric=aqi', condensation: '/app/history?metric=dew' }

async function members(c: Db, houseId: string) {
  return q<Member>(
    `SELECT u.id, u.email, u.temp_unit FROM house_members m JOIN users u ON u.id = m.user_id WHERE m.house_id = $1 AND u.password_hash IS NOT NULL`,
    [houseId],
    c,
  )
}

/** Email everyone in the house and push to their phones. Each member gets their own units. */
async function send(c: Db, houseId: string, kind: string, tag: string, subject: Text, title: Text, lines: Text[], button = 'Open dashboard') {
  const ms = await members(c, houseId)
  for (const m of ms) {
    await sendEmail(
      m.email,
      txt(subject, m),
      txt(title, m),
      [...lines.map((p) => ({ p: txt(p, m) })), { button: { label: button, url: `${env.appUrl()}${ALERT_URL[kind] ?? '/app'}` } }, { small: 'Change alert settings in the portal under Alerts.' }],
      'alert',
    )
  }
  // Phones with the CobSci app installed and notifications on also get a push notification.
  // Push text is per user too, so group users by unit.
  for (const unit of ['F', 'C'] as const) {
    const group = ms.filter((m) => m.temp_unit === unit)
    if (!group.length) continue
    await pushToUsers(
      group.map((m) => m.id),
      { title: txt(title, group[0]), body: txt(lines[0], group[0]), url: ALERT_URL[kind] ?? '/app', tag },
    ).catch((e) => console.error('push failed', e))
  }
}

async function notify(c: Db, eventId: number, houseId: string, deviceId: string, kind: string, subject: Text, title: Text, lines: Text[], button?: string) {
  const recent = await one(
    `SELECT 1 FROM alert_events WHERE device_id = $1 AND kind = $2 AND notified_at > now() - make_interval(hours => $3) AND id <> $4`,
    [deviceId, kind, RENOTIFY_HOURS, eventId],
    c,
  )
  if (recent) return
  await send(c, houseId, kind, `${kind}-${deviceId}`, subject, title, lines, button)
  await q('UPDATE alert_events SET notified_at = now() WHERE id = $1', [eventId], c)
}

/** Latest stored outdoor conditions near the house (no network: this runs on every sensor upload). */
async function outdoorFor(c: Db, houseId: string) {
  return one<{ temp_c: number | null; aqi: number | null }>(
    `SELECT (array_agg(o.temp_c ORDER BY o.t DESC) FILTER (WHERE o.temp_c IS NOT NULL))[1] AS temp_c,
            (array_agg(o.aqi ORDER BY o.t DESC) FILTER (WHERE o.aqi IS NOT NULL))[1] AS aqi
       FROM houses h JOIN outdoor_readings o ON o.zip = h.zip
      WHERE h.id = $1 AND o.t > now() - interval '3 hours'`,
    [houseId],
    c,
  )
}

/** Called on every accepted upload with the newest reading. */
export async function evaluateCo2(c: Db, houseId: string, deviceId: string, roomId: string | null, co2: number) {
  const rule = await ruleFor(c, houseId, roomId, 'co2')
  const open = await one<{ id: number; threshold: number }>(
    `SELECT id, threshold FROM alert_events WHERE device_id = $1 AND kind = 'co2' AND resolved_at IS NULL`,
    [deviceId],
    c,
  )
  if (open) {
    if (!rule?.enabled || co2 < open.threshold - HYSTERESIS_PPM) {
      await q('UPDATE alert_events SET resolved_at = now() WHERE id = $1', [open.id], c)
    } else {
      await q('UPDATE alert_events SET value = greatest(value, $2) WHERE id = $1', [open.id, co2], c)
    }
    return
  }
  if (!rule?.enabled || co2 < rule.threshold) return
  const ev = await one<{ id: number }>(
    `INSERT INTO alert_events (house_id, device_id, room_id, kind, value, threshold) VALUES ($1,$2,$3,'co2',$4,$5) RETURNING id`,
    [houseId, deviceId, roomId, co2, rule.threshold],
    c,
  )
  const name = await roomName(c, roomId)
  // The usual "open a window" is wrong during smoke or high ozone, so the advice depends on outdoor conditions.
  const outside = await outdoorFor(c, houseId)
  await notify(c, ev!.id, houseId, deviceId, 'co2', `CO2 is high in ${name}`, `CO2 is ${co2} ppm in ${name}`, [
    (m) => `Your alert level is ${rule.threshold} ppm. ${ventilationAdvice(outside, m.temp_unit)}`,
  ])
}

export async function resolveOffline(c: Db, deviceId: string) {
  await q(`UPDATE alert_events SET resolved_at = now() WHERE device_id = $1 AND kind = 'offline' AND resolved_at IS NULL`, [deviceId], c)
}

/** Cron: open "offline" alerts for devices that went quiet longer than their house rule. */
export async function checkOffline(c: Db): Promise<number> {
  // "Offline" means no new readings: either the unit stopped contacting us, or (firmware v10+,
  // which keeps checking in) it's connected but its CO2 sensor has stopped producing data.
  const rows = await q<{ id: string; house_id: string; room_id: string | null; last_seen_at: Date; connected: boolean; threshold: number }>(
    `SELECT d.id, d.house_id, d.room_id, d.last_seen_at, d.last_seen_at > now() - interval '20 minutes' AS connected, r.threshold
       FROM devices d
       JOIN LATERAL (
         SELECT threshold, enabled FROM alert_rules ar
          WHERE ar.house_id = d.house_id AND ar.kind = 'offline' AND (ar.room_id = d.room_id OR ar.room_id IS NULL)
          ORDER BY ar.room_id NULLS LAST LIMIT 1) r ON r.enabled
      WHERE d.status = 'assigned' AND d.last_seen_at IS NOT NULL
        AND coalesce(d.last_reading_at, d.last_seen_at) < now() - make_interval(hours => r.threshold)
        AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.device_id = d.id AND e.kind = 'offline' AND e.resolved_at IS NULL)`,
    [],
    c,
  )
  for (const d of rows) {
    const ev = await one<{ id: number }>(
      `INSERT INTO alert_events (house_id, device_id, room_id, kind, threshold) VALUES ($1,$2,$3,'offline',$4) RETURNING id`,
      [d.house_id, d.id, d.room_id, d.threshold],
      c,
    )
    const name = await roomName(c, d.room_id)
    if (d.connected) {
      await notify(c, ev!.id, d.house_id, d.id, 'offline', `${name} sensor isn't measuring`, `${name} hasn't sent a CO2 reading for ${d.threshold} hours`, [
        'The sensor is still connected, but its CO2 sensor has stopped producing readings. Unplug it for 10 seconds and plug it back in. If that doesn\u2019t help, contact us from the Help page.',
      ])
    } else {
      await notify(c, ev!.id, d.house_id, d.id, 'offline', `${name} sensor is offline`, `${name} hasn't reported for ${d.threshold} hours`, [
        'This usually means the sensor lost power or WiFi. Check it is plugged in. If your WiFi name or password changed, hold the button on the back for 5 seconds to rejoin.',
      ])
    }
  }
  return rows.length
}

const AQI_HYSTERESIS = 15 // close an outdoor AQI alert once it drops this far below the level
const houseTag = (houseId: string) => `house:${houseId}` // device_id for house-wide alerts

/**
 * Cron: outdoor air quality alerts. Opens when the latest AQI near a house (last 2 hours) reaches the
 * house's level, and sends an all-clear when it has dropped back down.
 */
export async function checkOutdoorAqi(c: Db): Promise<{ opened: number; cleared: number }> {
  const rows = await q<{ house_id: string; threshold: number; enabled: boolean; aqi: number | null; param: string | null; open_id: number | null; open_threshold: number | null; notified: boolean }>(
    `SELECT h.id AS house_id, r.threshold, r.enabled, o.aqi, o.aqi_param AS param, e.id AS open_id, e.threshold AS open_threshold, e.notified_at IS NOT NULL AS notified
       FROM houses h
       JOIN alert_rules r ON r.house_id = h.id AND r.kind = 'aqi' AND r.room_id IS NULL
       LEFT JOIN LATERAL (SELECT aqi, aqi_param FROM outdoor_readings WHERE zip = h.zip AND aqi IS NOT NULL AND t > now() - interval '2 hours' ORDER BY t DESC LIMIT 1) o ON true
       LEFT JOIN alert_events e ON e.device_id = 'house:' || h.id AND e.kind = 'aqi' AND e.resolved_at IS NULL
      WHERE h.zip IS NOT NULL AND (r.enabled OR e.id IS NOT NULL)`,
    [],
    c,
  )
  let opened = 0
  let cleared = 0
  for (const r of rows) {
    if (r.open_id) {
      if (!r.enabled) {
        await q('UPDATE alert_events SET resolved_at = now() WHERE id = $1', [r.open_id], c)
      } else if (r.aqi != null && r.aqi < r.open_threshold! - AQI_HYSTERESIS) {
        await q('UPDATE alert_events SET resolved_at = now() WHERE id = $1', [r.open_id], c)
        cleared++
        if (r.notified)
          await send(c, r.house_id, 'aqi', `aqi-${r.house_id}`, 'Outdoor air has improved', `Outdoor air quality is back to AQI ${r.aqi}`, [
            `Air quality near you is ${aqiBand(r.aqi).label.toLowerCase()} again (AQI ${r.aqi}). It's fine to open windows to bring CO2 down.`,
          ])
      } else if (r.aqi != null) {
        await q('UPDATE alert_events SET value = greatest(value, $2) WHERE id = $1', [r.open_id, r.aqi], c)
      }
      continue
    }
    if (r.aqi == null || r.aqi < r.threshold) continue
    const ev = await one<{ id: number }>(
      `INSERT INTO alert_events (house_id, device_id, kind, value, threshold) VALUES ($1,$2,'aqi',$3,$4) RETURNING id`,
      [r.house_id, houseTag(r.house_id), r.aqi, r.threshold],
      c,
    )
    opened++
    const band = aqiBand(r.aqi).label.toLowerCase()
    const what = r.param === 'OZONE' ? 'ozone' : r.param === 'PM2.5' ? 'fine particles (often smoke)' : 'pollution'
    await notify(c, ev!.id, r.house_id, houseTag(r.house_id), 'aqi', `Outdoor air is ${band} near you`, `Outdoor AQI is ${r.aqi}: close your windows`, [
      `Air quality near you is ${band} (AQI ${r.aqi}, mostly ${what}). Keep windows and doors closed. If CO2 climbs indoors, run your HVAC fan with a good filter or an air purifier rather than opening windows.`,
      r.aqi >= 151
        ? 'Everyone should limit time outdoors. People with asthma, heart or lung conditions, older adults, children and pregnant people should avoid it.'
        : 'People with asthma, heart or lung conditions, older adults, children and pregnant people should limit time outdoors.',
      "We'll let you know when it improves.",
    ], 'See outdoor air quality')
  }
  return { opened, cleared }
}

const localHour = (tz: string, when: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(when))

/**
 * Cron: evening warning (4–9 pm local) when tonight's forecast low will make windows cold enough for
 * the room's moisture to condense on them. At most one per house per night; it closes the next morning.
 */
export async function checkCondensation(c: Db, now = new Date()): Promise<number> {
  await q(`UPDATE alert_events SET resolved_at = now() WHERE kind = 'condensation' AND resolved_at IS NULL AND started_at < now() - interval '14 hours'`, [], c)
  const houses = await q<{ id: string; timezone: string; low: number }>(
    `SELECT h.id, h.timezone, a.tonight_low_c AS low
       FROM houses h
       JOIN alert_rules r ON r.house_id = h.id AND r.kind = 'condensation' AND r.room_id IS NULL AND r.enabled
       JOIN outdoor_areas a ON a.zip = h.zip
      WHERE a.tonight_low_c IS NOT NULL AND a.forecast_fetched_at > now() - interval '12 hours'
        AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.house_id = h.id AND e.kind = 'condensation' AND e.started_at > now() - interval '20 hours')`,
    [],
    c,
  )
  let n = 0
  for (const h of houses) {
    const hr = localHour(h.timezone, now)
    if (hr < 16 || hr > 21) continue
    const rooms = await q<{ room_id: string | null; room: string | null; t: number; rh: number }>(
      `SELECT d.room_id, r.name AS room, d.last_temp_c AS t, d.last_humidity AS rh
         FROM devices d LEFT JOIN rooms r ON r.id = d.room_id
        WHERE d.house_id = $1 AND d.last_reading_at > now() - interval '1 hour' AND d.last_temp_c IS NOT NULL AND d.last_humidity IS NOT NULL`,
      [h.id],
      c,
    )
    const risky = rooms
      .map((r) => ({ ...r, dew: dewPointC(r.t, r.rh), ...condensationRisk(r.t, dewPointC(r.t, r.rh), h.low) }))
      .filter((r) => r.risk)
      .sort((a, b) => b.margin - a.margin)
    if (!risky.length) continue
    const worst = risky[0]
    const names = risky.map((r) => r.room ?? 'an unnamed room')
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
    const ev = await one<{ id: number }>(
      `INSERT INTO alert_events (house_id, device_id, room_id, kind, value, threshold) VALUES ($1,$2,$3,'condensation',$4,$5) RETURNING id`,
      [h.id, houseTag(h.id), worst.room_id, Math.round(worst.dew * 10) / 10, Math.round(h.low)],
      c,
    )
    n++
    const u = (m: Member) => m.temp_unit
    await notify(c, ev!.id, h.id, houseTag(h.id), 'condensation',
      `Condensation likely on windows tonight`,
      (m) => `Tonight's low is ${tempTxt(h.low, u(m))}: expect wet windows in ${list}`,
      [
        (m) => `With tonight's low near ${tempTxt(h.low, u(m))}, the inside of ordinary double-pane windows will get down to about ${tempTxt(worst.surface, u(m))}. The dew point in ${worst.room ?? 'one room'} is ${tempTxt(worst.dew, u(m))}, so moisture will condense on the glass and frames. If it happens often, mold can grow there.`,
        'To prevent it tonight: run bathroom and kitchen fans during and after showers and cooking, avoid drying laundry indoors, open curtains and blinds a little so warm air reaches the glass, and keep the room from getting too cold overnight. A short burst of fresh air before bed also helps, because cold outdoor air holds very little water.',
      ], 'See dew point')
  }
  return n
}
