// The help assistant's tools. All of them are scoped to the signed-in customer's current house,
// which comes from their session (ToolCtx), never from what the model sends. The only one that
// changes anything is escalate_to_support, which opens a support request (rate limited).

import type Anthropic from '@anthropic-ai/sdk'
import { dewPointC, absoluteHumidity } from '../humidity'
import { z } from 'zod'
import { q, one } from '../db'
import { latestGeneralVersion } from '../firmware'
import { signalBars, co2Band, BAND_LABEL, fmtTemp } from '../units'
import { normalizeDeviceId, DEVICE_ID_RE } from '../devices'
import { createSupportRequest, SupportRateLimited } from '../support'
import type { HouseRef } from '../houses-core'

export type ToolCtx = {
  user: { id: string; email: string; name?: string | null; temp_unit?: 'F' | 'C' }
  house: HouseRef
  conversationId: string
}

// ---------- diagnosis (pure, unit-tested) ----------

export type DeviceHealth = {
  id: string
  room: string | null
  status: string
  fw_version: number | null
  last_seen_at: Date | null
  last_reading_at: Date | null
  last_rssi: number | null
  last_co2: number | null
  last_temp_c: number | null
  last_humidity: number | null
  ingest_errors: number
  last_error: string | null
  last_error_at: Date | null
  sensor_state: string | null
  display_on: boolean
}

export type DiagnosisState = 'online' | 'online_no_readings' | 'offline' | 'never_connected' | 'rejected' | 'blocked'

export type Diagnosis = {
  state: DiagnosisState
  summary: string
  findings: string[]
  customer_can_fix: boolean
  next_steps: string[]
}

/** A sensor that checked in this recently counts as online (it checks in at least every 5 min). */
/** Latest reading with the derived values customers see in the app (dew point, absolute humidity). */
function latestReading(
  d: { last_reading_at: Date | null; last_co2: number | null; last_temp_c: number | null; last_humidity: number | null },
  tz: string,
  unit: 'F' | 'C',
) {
  const both = d.last_temp_c != null && d.last_humidity != null
  return {
    at: localTime(d.last_reading_at, tz),
    co2_ppm: d.last_co2,
    temperature: fmtTemp(d.last_temp_c, unit),
    humidity_pct: d.last_humidity != null ? Math.round(d.last_humidity) : null,
    dew_point: both ? fmtTemp(dewPointC(d.last_temp_c!, d.last_humidity!), unit) : null,
    absolute_humidity_g_m3: both ? Math.round(absoluteHumidity(d.last_temp_c!, d.last_humidity!) * 10) / 10 : null,
  }
}

export const ONLINE_WINDOW_MIN = 45 // devices check in at :00 and :30
/** Online but no CO2 reading for this long = the sensor inside has stopped measuring. */
export const READING_STALE_MIN = 45

const minutesSince = (d: Date | null, now: Date) => (d ? (now.getTime() - new Date(d).getTime()) / 60000 : Infinity)

export function ago(minutes: number): string {
  if (!Number.isFinite(minutes)) return 'never'
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${Math.round(minutes)} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} days ago`
}

export function signalText(rssi: number | null): string | null {
  if (rssi == null) return null
  const bars = signalBars(rssi)
  const word = bars >= 4 ? 'excellent' : bars === 3 ? 'good' : bars === 2 ? 'fair' : 'weak'
  return `${word} (${bars} of 4 bars, ${rssi} dBm)`
}

/** Turns a sensor's stored health fields into plain facts and next steps for the assistant. */
export function diagnose(d: DeviceHealth, now: Date, latestFw: number | null): Diagnosis {
  const findings: string[] = []
  const seenMin = minutesSince(d.last_seen_at, now)
  const readingMin = minutesSince(d.last_reading_at, now)
  const errorMin = minutesSince(d.last_error_at, now)
  const bars = d.last_rssi == null ? null : signalBars(d.last_rssi)
  const sig = signalText(d.last_rssi)

  if (['revoked', 'defective', 'returned'].includes(d.status)) {
    return {
      state: 'blocked',
      summary: `This sensor is marked as ${d.status} in our system, so its readings are not accepted.`,
      findings: [`Status: ${d.status}`],
      customer_can_fix: false,
      next_steps: ['Contact support: only staff can change this.'],
    }
  }

  // Reaching our servers but being refused: the latest error is newer than the last good check-in.
  const rejected = d.ingest_errors > 0 && d.last_error && errorMin < 24 * 60 && errorMin <= seenMin
  if (rejected) {
    const err = d.last_error!
    if (err === 'clock skew') {
      findings.push(`Uploads refused ${ago(errorMin)} because the sensor's clock is wrong (${d.ingest_errors} times in a row).`)
      return {
        state: 'rejected',
        summary: 'The sensor reaches our servers but its clock is off, so its uploads are refused. It normally corrects its clock by itself from the internet.',
        findings,
        customer_can_fix: true,
        next_steps: [
          'Unplug the sensor for 10 seconds and plug it back in, so it re-syncs its clock.',
          'If uploads are still refused after 15 minutes, contact support (a network that blocks internet time servers can cause this).',
        ],
      }
    }
    findings.push(`Uploads refused ${ago(errorMin)}: ${err === 'bad signature' ? 'its security key does not match our records' : 'it tried to register with a different security key than the one on file'} (${d.ingest_errors} times in a row).`)
    return {
      state: 'rejected',
      summary: "The sensor reaches our servers but they refuse its data because its security key doesn't match. This can't be fixed at home.",
      findings,
      customer_can_fix: false,
      next_steps: ['Contact support: staff need to reset the sensor\'s key. The customer can leave it plugged in.'],
    }
  }

  if (!d.last_seen_at) {
    return {
      state: 'never_connected',
      summary: 'This sensor has never reached our servers, so it has not got online yet (or it has never been powered on with WiFi set up).',
      findings: ['Never checked in.'],
      customer_can_fix: true,
      next_steps: [
        'Check it is plugged in and the screen is on.',
        'If the screen shows "SETUP" and a QR code, it has no WiFi yet: scan the code and choose a 2.4 GHz network.',
        'If it shows "Connecting...", give it a few minutes.',
        'If it shows "Not registered", contact support with the code shown on the screen.',
      ],
    }
  }

  if (sig) findings.push(`WiFi signal at last check-in: ${sig}.`)
  if (d.fw_version != null && latestFw != null && d.fw_version < latestFw)
    findings.push(`Software v${d.fw_version}; the current version is v${latestFw}. Updates install automatically while it is online.`)
  else if (d.fw_version != null) findings.push(`Software v${d.fw_version} (up to date).`)
  if (!d.display_on) findings.push('"Screen & light" is turned off for this sensor in the app, so its screen and light are dark on purpose.')

  if (seenMin <= ONLINE_WINDOW_MIN) {
    findings.unshift(`Last check-in: ${ago(seenMin)}.`)
    const noReadings = d.sensor_state === 'missing' || d.sensor_state === 'no_data' || readingMin > READING_STALE_MIN
    if (noReadings) {
      findings.push(`Last CO2 reading: ${ago(readingMin)}${d.sensor_state && d.sensor_state !== 'ok' ? ` (the sensor reports its CO2 part as "${d.sensor_state === 'missing' ? 'not detected' : 'not giving data'}")` : ''}.`)
      return {
        state: 'online_no_readings',
        summary: 'The sensor is online and checking in, but its CO2 sensor part is not giving readings.',
        findings,
        customer_can_fix: true,
        next_steps: ['Unplug it for 10 seconds and plug it back in.', 'If readings do not come back within 30 minutes, contact support.'],
      }
    }
    if (bars != null && bars <= 1) {
      return {
        state: 'online',
        summary: 'The sensor is online and measuring, but its WiFi signal is weak, which can cause drop-outs.',
        findings,
        customer_can_fix: true,
        next_steps: ['Move it closer to the router or away from metal, fridges, microwaves and thick walls, or add a WiFi extender.'],
      }
    }
    return { state: 'online', summary: 'The sensor is online and measuring normally.', findings, customer_can_fix: true, next_steps: [] }
  }

  findings.unshift(`Last check-in: ${ago(seenMin)}.`)
  const steps = [
    'Check it still has power (is the screen on?).',
    'Ask whether the WiFi changed (new router, new password, power cut). If so, hold the button on the back for 5 seconds and set up WiFi again.',
    'Otherwise unplug it for 10 seconds, plug it back in and wait 5 minutes.',
  ]
  if (bars != null && bars <= 1) steps.push('Its signal was weak before it went quiet: moving it closer to the router may help.')
  return {
    state: 'offline',
    summary: `The sensor has not checked in for ${ago(seenMin).replace(' ago', '')}. Readings it saved while offline are sent when it reconnects.`,
    findings,
    customer_can_fix: true,
    next_steps: steps,
  }
}

// ---------- data access ----------

const DEVICE_COLS = `d.id, r.name AS room, d.status, d.fw_version, d.last_seen_at, d.last_reading_at, d.last_rssi, d.last_co2,
  d.last_temp_c, d.last_humidity, d.ingest_errors, d.last_error, d.last_error_at, d.sensor_state, d.display_on`

export function localTime(d: Date | null, tz: string): string | null {
  if (!d) return null
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(d))
}

async function houseDevices(houseId: string): Promise<DeviceHealth[]> {
  return q<DeviceHealth>(`SELECT ${DEVICE_COLS} FROM devices d LEFT JOIN rooms r ON r.id = d.room_id WHERE d.house_id = $1 ORDER BY r.name NULLS LAST, d.id`, [houseId])
}

/** A device in this house, by DEVICE_ID or by (case-insensitive) room name. */
async function findHouseDevice(houseId: string, ref: string): Promise<DeviceHealth | null> {
  const id = normalizeDeviceId(ref)
  if (DEVICE_ID_RE.test(id)) return one<DeviceHealth>(`SELECT ${DEVICE_COLS} FROM devices d LEFT JOIN rooms r ON r.id = d.room_id WHERE d.house_id = $1 AND d.id = $2`, [houseId, id])
  const rows = await q<DeviceHealth>(
    `SELECT ${DEVICE_COLS} FROM devices d LEFT JOIN rooms r ON r.id = d.room_id WHERE d.house_id = $1 AND lower(r.name) = lower($2)`,
    [houseId, ref.trim()],
  )
  return rows.length === 1 ? rows[0] : null
}

// ---------- tool definitions ----------

const ListInput = z.object({}).strict()
const DiagnoseInput = z.object({ sensor: z.string().min(1).max(64) }).strict()
const ReadingsInput = z.object({ sensor: z.string().min(1).max(64), hours: z.number().int().min(1).max(168).optional() }).strict()
const CheckIdInput = z.object({ device_id: z.string().min(1).max(64) }).strict()
const EscalateInput = z.object({ subject: z.string().min(1).max(120), summary: z.string().min(1).max(4000) }).strict()

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'list_my_sensors',
    description:
      "Lists every sensor in the customer's current house: room name, device ID, whether it is online, last check-in and last CO2 reading, plus the house name and time zone. Call this first whenever the customer asks about their sensors, a room, or a connection problem.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    eager_input_streaming: true,
  },
  {
    name: 'diagnose_sensor',
    description:
      "Full health check for one sensor in the customer's house: online/offline state, last check-in, WiFi signal, software version, whether our servers are refusing its uploads, whether its CO2 part is measuring, and suggested next steps. Use it for any 'not working / offline / not showing up / strange readings' question.",
    input_schema: {
      type: 'object',
      properties: { sensor: { type: 'string', description: 'The device ID (esp32-…) from list_my_sensors, or the exact room name.' } },
      required: ['sensor'],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: 'recent_readings',
    description:
      "Summary of one sensor's recent readings: latest values (including dew point and absolute humidity), CO2 minimum / average / maximum per day, average temperature, humidity, dew point and absolute humidity per day, and gaps where no readings arrived. Use for questions about high or odd readings, dampness or condensation, or to see when a sensor stopped reporting.",
    input_schema: {
      type: 'object',
      properties: {
        sensor: { type: 'string', description: 'The device ID (esp32-…) from list_my_sensors, or the exact room name.' },
        hours: { type: 'integer', description: 'How far back to look, 1–168 hours. Default 24.' },
      },
      required: ['sensor'],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: 'check_device_id',
    description:
      "Looks up a sensor by the device ID the customer reads from its label or screen (esp32- followed by 12 characters) when it isn't in their house: tells you whether it is registered, linked to a house, or has tried to connect. Doesn't reveal other customers' details.",
    input_schema: {
      type: 'object',
      properties: { device_id: { type: 'string', description: 'Device ID such as esp32-A1B2C3D4E5F6.' } },
      required: ['device_id'],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: 'escalate_to_support',
    description:
      "Opens a support request for a person on the CobSci team, with this chat and the house's sensor status attached. Only call it after the customer has said yes to being handed over. Returns the request number.",
    input_schema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Short subject, e.g. "Bedroom sensor offline since Tuesday".' },
        summary: { type: 'string', description: 'For the support agent: what the customer reported, what the tools showed, what was already tried.' },
      },
      required: ['subject', 'summary'],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
]

/** Short labels for the chat UI while a tool runs. */
export const TOOL_LABELS: Record<string, string> = {
  list_my_sensors: 'Looking up your sensors',
  diagnose_sensor: 'Checking the sensor',
  recent_readings: 'Looking at recent readings',
  check_device_id: 'Looking up that device ID',
  escalate_to_support: 'Passing this to our support team',
}

export type ToolOutcome = { content: string; isError?: boolean; supportRequestId?: number }

const json = (v: unknown): ToolOutcome => ({ content: JSON.stringify(v) })
const fail = (msg: string): ToolOutcome => ({ content: msg, isError: true })

/** Validates the model's input against the tool's schema, then runs it for this customer's house. */
export async function runTool(name: string, input: unknown, ctx: ToolCtx, now = new Date()): Promise<ToolOutcome> {
  const tz = ctx.house.timezone
  const unit = ctx.user.temp_unit === 'C' ? 'C' : 'F'
  switch (name) {
    case 'list_my_sensors': {
      if (!ListInput.safeParse(input ?? {}).success) return fail('This tool takes no input.')
      const devices = await houseDevices(ctx.house.id)
      const latestFw = await latestGeneralVersion()
      return json({
        house: ctx.house.name,
        time_zone: tz,
        customer_role: ctx.house.role,
        now: localTime(now, tz),
        sensors: devices.map((d) => {
          const dx = diagnose(d, now, latestFw)
          return {
            device_id: d.id,
            room: d.room ?? 'Unnamed device',
            state: dx.state,
            last_check_in: d.last_seen_at ? `${localTime(d.last_seen_at, tz)} (${ago(minutesSince(d.last_seen_at, now))})` : 'never',
            last_co2_ppm: d.last_co2,
            last_co2_band: d.last_co2 != null ? BAND_LABEL[co2Band(d.last_co2)!] : null,
          }
        }),
        note: devices.length === 0 ? 'No sensors are in this house yet. Ordered sensors are added when they ship; others are claimed under Settings with the label code.' : undefined,
      })
    }
    case 'diagnose_sensor': {
      const p = DiagnoseInput.safeParse(input)
      if (!p.success) return fail('Give the sensor as a device ID or a room name.')
      const d = await findHouseDevice(ctx.house.id, p.data.sensor)
      if (!d) return fail(`No single sensor in this house matches "${p.data.sensor}". Call list_my_sensors and use a device ID from it.`)
      const dx = diagnose(d, now, await latestGeneralVersion())
      return json({
        device_id: d.id,
        room: d.room ?? 'Unnamed device',
        ...dx,
        last_check_in: localTime(d.last_seen_at, tz),
        last_reading: d.last_reading_at
          ? latestReading(d, tz, unit)
          : null,
      })
    }
    case 'recent_readings': {
      const p = ReadingsInput.safeParse(input)
      if (!p.success) return fail('Give the sensor as a device ID or a room name, and hours as a whole number from 1 to 168.')
      const d = await findHouseDevice(ctx.house.id, p.data.sensor)
      if (!d) return fail(`No single sensor in this house matches "${p.data.sensor}". Call list_my_sensors and use a device ID from it.`)
      const hours = p.data.hours ?? 24
      const from = new Date(now.getTime() - hours * 3600_000)
      // Only readings recorded while the sensor was in this house.
      const days = await q<{ day: string; n: number; min: number; avg: number; max: number; temp_c: number; hum: number }>(
        `SELECT to_char(time AT TIME ZONE $4, 'Dy Mon DD') AS day, count(*)::int AS n, min(co2) AS min, round(avg(co2))::int AS avg, max(co2) AS max,
                avg(temp_c)::float AS temp_c, avg(humidity)::float AS hum
           FROM readings WHERE device_id = $1 AND house_id = $2 AND time >= $3
          GROUP BY 1, date_trunc('day', time AT TIME ZONE $4) ORDER BY date_trunc('day', time AT TIME ZONE $4)`,
        [d.id, ctx.house.id, from, tz],
      )
      const gaps = await q<{ start: Date; end: Date; minutes: number }>(
        `SELECT prev AS start, time AS "end", round(extract(epoch FROM time - prev) / 60)::int AS minutes FROM (
           SELECT time, lag(time) OVER (ORDER BY time) AS prev FROM readings WHERE device_id = $1 AND house_id = $2 AND time >= $3
         ) x WHERE prev IS NOT NULL AND time - prev > interval '30 minutes' ORDER BY minutes DESC LIMIT 5`,
        [d.id, ctx.house.id, from],
      )
      const total = days.reduce((s, x) => s + x.n, 0)
      return json({
        device_id: d.id,
        room: d.room ?? 'Unnamed device',
        period: `last ${hours} h`,
        readings_received: total,
        readings_expected: Math.round((hours * 60) / 5),
        latest: d.last_reading_at
          ? latestReading(d, tz, unit)
          : null,
        co2_by_day: days.map((x) => ({ day: x.day, readings: x.n, min_ppm: x.min, avg_ppm: x.avg, max_ppm: x.max })),
        humidity_by_day: days.map((x) => ({
          day: x.day,
          avg_temperature: fmtTemp(x.temp_c, unit),
          avg_humidity_pct: Math.round(x.hum),
          avg_dew_point: fmtTemp(dewPointC(x.temp_c, x.hum), unit),
          avg_absolute_humidity_g_m3: Math.round(absoluteHumidity(x.temp_c, x.hum) * 10) / 10,
        })),
        longest_gaps: gaps.map((g) => ({ from: localTime(g.start, tz), to: localTime(g.end, tz), minutes: g.minutes })),
      })
    }
    case 'check_device_id': {
      const p = CheckIdInput.safeParse(input)
      if (!p.success) return fail('Give a device ID such as esp32-A1B2C3D4E5F6.')
      const id = normalizeDeviceId(p.data.device_id)
      if (!DEVICE_ID_RE.test(id)) return json({ device_id: p.data.device_id, result: 'not_a_device_id', meaning: 'That is not a valid device ID. It looks like esp32- followed by 12 letters and digits (0–9, A–F).' })
      const dev = await one<{ house_id: string | null; status: string; last_seen_at: Date | null }>('SELECT house_id, status, last_seen_at FROM devices WHERE id = $1', [id])
      if (dev?.house_id === ctx.house.id) return json({ device_id: id, result: 'in_this_house', meaning: 'This sensor is in the current house; use diagnose_sensor on it.' })
      if (dev?.house_id) return json({ device_id: id, result: 'linked_elsewhere', meaning: 'This sensor is linked to a different account or house. If the customer has several houses, they can switch house at the top of the app. Otherwise, offer support.' })
      if (dev && ['revoked', 'defective', 'returned'].includes(dev.status)) return json({ device_id: id, result: 'blocked', meaning: 'This unit is blocked in our system. Offer support.' })
      if (dev)
        return json({
          device_id: id,
          result: 'not_linked',
          reaching_our_servers: dev.last_seen_at ? `yes, last ${ago(minutesSince(dev.last_seen_at, now))}` : 'not yet',
          meaning: 'Registered but not in anyone\'s house. A house owner adds it under Settings with the claim code printed on its label (or by scanning the label\'s QR code). No label? Offer support.',
        })
      const unknown = await one<{ last_seen_at: Date }>('SELECT last_seen_at FROM unknown_devices WHERE device_id = $1', [id])
      if (unknown) return json({ device_id: id, result: 'not_registered', meaning: `It tried to connect (${ago(minutesSince(unknown.last_seen_at, now))}) but it isn't registered with us. Only staff can fix this. Offer support.` })
      return json({ device_id: id, result: 'not_found', meaning: 'No sensor with that ID is registered and it has never contacted us. Ask the customer to double-check the ID (0 vs O, 8 vs B); if it is right, offer support.' })
    }
    case 'escalate_to_support': {
      const p = EscalateInput.safeParse(input)
      if (!p.success) return fail('Give a subject (up to 120 characters) and a summary.')
      try {
        const id = await createSupportRequest(ctx.user, ctx.house, p.data.subject, `${p.data.summary}\n\n(Opened by the help assistant.)`, {
          assistant_conversation_id: ctx.conversationId,
        })
        return { ...json({ request_number: id, reply_to: ctx.user.email }), supportRequestId: id }
      } catch (e) {
        if (e instanceof SupportRateLimited) return fail('The customer has sent too many support requests in the last hour. Ask them to try again later or email support directly.')
        throw e
      }
    }
    default:
      return fail(`Unknown tool ${name}.`)
  }
}
