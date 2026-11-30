import { describe, it, expect } from 'vitest'
import crypto from 'node:crypto'
import { q, one } from '../src/lib/db'
import { createHouse, type HouseRef } from '../src/lib/houses-core'
import { claimDevice } from '../src/lib/devices'
import { provisioned, enroll, upload, nowS } from './helpers'
import { diagnose, runTool, type DeviceHealth, type ToolCtx } from '../src/lib/assistant/tools'
import { runAssistantTurn, sanitizeForReplay, pendingToolCalls, loadHistory, createConversation, FALLBACK_TEXT, type AssistantEvent, type StreamingClient } from '../src/lib/assistant/agent'

const NOW = new Date('2026-11-29T18:00:00Z')
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60000)

const base: DeviceHealth = {
  id: 'esp32-AABBCCDDEEFF',
  room: 'Bedroom',
  status: 'assigned',
  fw_version: 12,
  last_seen_at: minsAgo(2),
  last_reading_at: minsAgo(3),
  last_rssi: -60,
  last_co2: 700,
  last_temp_c: 21,
  last_humidity: 40,
  ingest_errors: 0,
  last_error: null,
  last_error_at: null,
  sensor_state: 'ok',
  display_on: true,
}

describe('assistant diagnosis', () => {
  it('reports a healthy sensor as online', () => {
    const d = diagnose(base, NOW, 12)
    expect(d.state).toBe('online')
    expect(d.findings.join(' ')).toContain('up to date')
  })

  it('separates never connected, offline and online-without-readings', () => {
    expect(diagnose({ ...base, last_seen_at: null, last_reading_at: null }, NOW, 12).state).toBe('never_connected')
    const off = diagnose({ ...base, last_seen_at: minsAgo(180), last_rssi: -88 }, NOW, 12)
    expect(off.state).toBe('offline')
    expect(off.summary).toContain('3 h')
    expect(off.next_steps.join(' ')).toMatch(/closer to the router/)
    expect(diagnose({ ...base, sensor_state: 'missing' }, NOW, 12).state).toBe('online_no_readings')
    expect(diagnose({ ...base, last_reading_at: minsAgo(90) }, NOW, 12).state).toBe('online_no_readings')
  })

  it('flags weak signal, old firmware and a dark screen', () => {
    const d = diagnose({ ...base, last_rssi: -86, fw_version: 10, display_on: false }, NOW, 12)
    expect(d.summary).toMatch(/weak/)
    expect(d.findings.join(' ')).toMatch(/v10.*v12/)
    expect(d.findings.join(' ')).toMatch(/Screen & light/)
  })

  it('sends rejected and blocked sensors to support', () => {
    const sig = diagnose({ ...base, last_seen_at: minsAgo(120), ingest_errors: 4, last_error: 'bad signature', last_error_at: minsAgo(1) }, NOW, 12)
    expect(sig.state).toBe('rejected')
    expect(sig.customer_can_fix).toBe(false)
    const clock = diagnose({ ...base, last_seen_at: minsAgo(120), ingest_errors: 2, last_error: 'clock skew', last_error_at: minsAgo(1) }, NOW, 12)
    expect(clock.customer_can_fix).toBe(true)
    // An old error followed by good check-ins is not a current problem.
    expect(diagnose({ ...base, ingest_errors: 0, last_error: 'bad signature', last_error_at: minsAgo(600) }, NOW, 12).state).toBe('online')
    expect(diagnose({ ...base, status: 'revoked' }, NOW, 12).state).toBe('blocked')
  })
})

describe('assistant replay rules', () => {
  it('drops the declined attempt before a fallback marker and only runs later tool calls', () => {
    const content: any[] = [
      { type: 'thinking', thinking: '', signature: 'a' },
      { type: 'text', text: 'Let me' },
      { type: 'tool_use', id: 't1', name: 'list_my_sensors', input: {} },
      { type: 'fallback', from: { model: 'x' }, to: { model: 'y' } },
      { type: 'thinking', thinking: '', signature: 'b' },
      { type: 'tool_use', id: 't2', name: 'list_my_sensors', input: {} },
    ]
    const clean = sanitizeForReplay(content)
    expect(clean.map((b) => b.type)).toEqual(['text', 'fallback', 'thinking', 'tool_use'])
    expect(pendingToolCalls(clean).map((b) => b.id)).toEqual(['t2'])
    expect(sanitizeForReplay(content.slice(0, 3))).toHaveLength(3)
  })
})

// ---------- with the database ----------

async function customer(): Promise<{ ctx: Omit<ToolCtx, 'conversationId'>; house: HouseRef }> {
  const email = `assist-${crypto.randomBytes(4).toString('hex')}@example.com`
  const u = await one(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Pat') RETURNING id, email, name, temp_unit`, [email])
  const houseId = await createHouse(await import('../src/lib/db').then((m) => m.pool()), u.id, 'Maple St')
  const house: HouseRef = { id: houseId, name: 'Maple St', timezone: 'America/New_York', role: 'owner' }
  return { ctx: { user: u, house }, house }
}

async function sensorIn(userId: string, houseId: string, room: string) {
  const d = await provisioned()
  const r = await claimDevice(userId, houseId, d.claimCode, room)
  expect(r.ok).toBe(true)
  await enroll(d)
  return d
}

describe('assistant tools', () => {
  it('only sees sensors in the customer’s own house', async () => {
    const a = await customer()
    const b = await customer()
    const mine = await sensorIn(a.ctx.user.id, a.house.id, 'Kitchen')
    await upload(mine, [[nowS() - 60, 640, 21.5, 45]])
    const theirs = await sensorIn(b.ctx.user.id, b.house.id, 'Office')

    const ctx = { ...a.ctx, conversationId: crypto.randomUUID() }
    const list = JSON.parse((await runTool('list_my_sensors', {}, ctx)).content)
    expect(list.sensors.map((s: any) => s.device_id)).toEqual([mine.id])
    expect(list.sensors[0].state).toBe('online')

    const byRoom = JSON.parse((await runTool('diagnose_sensor', { sensor: 'kitchen' }, ctx)).content)
    expect(byRoom.device_id).toBe(mine.id)
    expect(byRoom.last_reading.co2_ppm).toBe(640)

    const other = await runTool('diagnose_sensor', { sensor: theirs.id }, ctx)
    expect(other.isError).toBe(true)
    const lookup = JSON.parse((await runTool('check_device_id', { device_id: theirs.id.toLowerCase() }, ctx)).content)
    expect(lookup.result).toBe('linked_elsewhere')
    expect(JSON.stringify(lookup)).not.toContain(b.house.id)

    const readings = JSON.parse((await runTool('recent_readings', { sensor: mine.id, hours: 6 }, ctx)).content)
    expect(readings.readings_received).toBe(1)
    expect(readings.co2_by_day[0].max_ppm).toBe(640)
  })

  it('gives dew point and absolute humidity for a sensor', async () => {
    const a = await customer()
    const mine = await sensorIn(a.ctx.user.id, a.house.id, 'Bedroom')
    await upload(mine, [[nowS() - 60, 700, 21, 58]]) // dew point ~12.5 °C / ~54.5 °F
    const ctx = { ...a.ctx, conversationId: crypto.randomUUID() }
    const dx = JSON.parse((await runTool('diagnose_sensor', { sensor: 'bedroom' }, ctx)).content)
    expect(dx.last_reading.humidity_pct).toBe(58)
    expect(dx.last_reading.dew_point).toMatch(/^5[45]\.\d°F$/)
    expect(dx.last_reading.absolute_humidity_g_m3).toBeCloseTo(10.6, 0)
    const r = JSON.parse((await runTool('recent_readings', { sensor: mine.id, hours: 6 }, ctx)).content)
    expect(r.latest.dew_point).toBe(dx.last_reading.dew_point)
    expect(r.humidity_by_day[0]).toMatchObject({ avg_humidity_pct: 58 })
    expect(r.humidity_by_day[0].avg_dew_point).toMatch(/°F$/)
  })

  it('rejects bad input and unknown IDs without throwing', async () => {
    const a = await customer()
    const ctx = { ...a.ctx, conversationId: crypto.randomUUID() }
    expect((await runTool('diagnose_sensor', { sensor: 5 }, ctx)).isError).toBe(true)
    expect((await runTool('recent_readings', { sensor: 'x', hours: 9999 }, ctx)).isError).toBe(true)
    expect(JSON.parse((await runTool('check_device_id', { device_id: 'hello' }, ctx)).content).result).toBe('not_a_device_id')
    expect(JSON.parse((await runTool('check_device_id', { device_id: 'esp32-000000000001' }, ctx)).content).result).toBe('not_found')
    const spare = await provisioned()
    expect(JSON.parse((await runTool('check_device_id', { device_id: spare.id }, ctx)).content).result).toBe('not_linked')
    expect((await runTool('nope', {}, ctx)).isError).toBe(true)
  })
})

/** A stand-in for the SDK client that plays back canned responses and records each request. */
function fakeClient(responses: any[]) {
  const requests: any[] = []
  const client: StreamingClient = {
    beta: {
      messages: {
        stream: (params) => {
          requests.push(structuredClone(params))
          const res = responses.shift()
          const handlers: ((d: string) => void)[] = []
          return {
            on: (_ev: 'text', cb: (d: string) => void) => handlers.push(cb),
            finalMessage: async () => {
              if (res instanceof Error) throw res
              for (const b of res.content) if (b.type === 'text') handlers.forEach((h) => h(b.text))
              return { id: 'msg', type: 'message', role: 'assistant', model: params.model, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 }, ...res }
            },
          }
        },
      },
    },
  }
  return { client, requests }
}

describe('assistant conversation loop', () => {
  it('runs tools, stores every turn and replays history unchanged', async () => {
    const a = await customer()
    await sensorIn(a.ctx.user.id, a.house.id, 'Bedroom')
    const conversationId = await createConversation(a.ctx.user.id, a.house.id)
    const ctx = { ...a.ctx, conversationId }
    const { client, requests } = fakeClient([
      { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 's1' }, { type: 'tool_use', id: 'tu1', name: 'list_my_sensors', input: {} }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Your bedroom sensor is online.' }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'You are welcome!' }] },
    ])
    const events: AssistantEvent[] = []
    await runAssistantTurn({ ctx, model: 'claude-opus-5-5', userText: 'Is my sensor ok?', emit: (e) => events.push(e), client })

    expect(events.filter((e) => e.type === 'tool')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'text').map((e: any) => e.text).join('')).toBe('Your bedroom sensor is online.')
    // Second request = first request + the tool call + its result, appended.
    expect(requests[1].messages).toHaveLength(3)
    expect(requests[1].messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' })
    expect(JSON.parse(requests[1].messages[2].content[0].content).sensors).toHaveLength(1)
    expect(requests[0]).toMatchObject({ fallbacks: 'default', output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' } })

    await runAssistantTurn({ ctx, model: 'claude-opus-5-5', userText: 'Thanks', emit: () => {}, client })
    const replayed = requests[2].messages
    expect(replayed.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(replayed[1].content[0]).toEqual({ type: 'thinking', thinking: '', signature: 's1' })
    expect(await loadHistory(conversationId)).toHaveLength(6)
    const conv = await one('SELECT input_tokens, output_tokens, cache_read_tokens FROM assistant_conversations WHERE id = $1', [conversationId])
    expect(Number(conv.input_tokens)).toBe(300)
    const visible = await q(`SELECT role, text FROM assistant_messages WHERE conversation_id = $1 AND visible ORDER BY id`, [conversationId])
    expect(visible.map((m) => m.text)).toEqual(['Is my sensor ok?', 'Your bedroom sensor is online.', 'Thanks', 'You are welcome!'])
  })

  it('replaces a refused or failed reply with a short apology the history can carry', async () => {
    const a = await customer()
    const conversationId = await createConversation(a.ctx.user.id, a.house.id)
    const ctx = { ...a.ctx, conversationId }
    const { client } = fakeClient([{ stop_reason: 'refusal', content: [{ type: 'text', text: 'partial' }] }, new Error('network down')])
    const events: AssistantEvent[] = []
    await runAssistantTurn({ ctx, model: 'claude-opus-5-5', userText: 'something odd', emit: (e) => events.push(e), client })
    expect(events.at(-1)).toEqual({ type: 'notice', text: FALLBACK_TEXT.refusal })
    await runAssistantTurn({ ctx, model: 'claude-opus-5-5', userText: 'again', emit: (e) => events.push(e), client })
    expect(events.at(-1)).toEqual({ type: 'notice', text: FALLBACK_TEXT.error })
    const hist = await loadHistory(conversationId)
    expect(hist.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(hist[1].content).toEqual([{ type: 'text', text: FALLBACK_TEXT.refusal }])
  })

  it('hands over to support with the chat attached', async () => {
    const a = await customer()
    const conversationId = await createConversation(a.ctx.user.id, a.house.id)
    const ctx = { ...a.ctx, conversationId }
    const { client } = fakeClient([
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu9', name: 'escalate_to_support', input: { subject: 'Sensor rejected', summary: 'Bad key, tried restart.' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done — request opened.' }] },
    ])
    const events: AssistantEvent[] = []
    await runAssistantTurn({ ctx, model: 'claude-opus-5-5', userText: 'yes please', emit: (e) => events.push(e), client })
    const esc = events.find((e) => e.type === 'escalated') as any
    expect(esc.requestId).toBeGreaterThan(0)
    const sr = await one('SELECT subject, context FROM support_requests WHERE id = $1', [esc.requestId])
    expect(sr.subject).toBe('Sensor rejected')
    expect(sr.context.assistant_conversation_id).toBe(conversationId)
    const conv = await one('SELECT support_request_id FROM assistant_conversations WHERE id = $1', [conversationId])
    expect(Number(conv.support_request_id)).toBe(esc.requestId)
  })
})
