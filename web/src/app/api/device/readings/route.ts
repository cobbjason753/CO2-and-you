import { after } from 'next/server'
import { handleReadings } from '@/lib/ingest'
import { maybeRunHousekeeping } from '@/lib/housekeeping'

export const dynamic = 'force-dynamic'
export const maxDuration = 60   // housekeeping runs after the response (below)

export async function POST(req: Request) {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
  const raw = await req.text()
  if (raw.length > 64_000) return Response.json({ error: 'too_large' }, { status: 413 })
  const r = await handleReadings(
    raw,
    { deviceId: req.headers.get('x-device-id'), ts: req.headers.get('x-timestamp'), sig: req.headers.get('x-signature') },
    ip,
  )
  // The database is awake for this upload anyway: run this half-hour's housekeeping now,
  // after the device has its answer, rather than waking it again on a separate schedule.
  if (r.status === 200) after(maybeRunHousekeeping)
  return Response.json(r.body, { status: r.status })
}
