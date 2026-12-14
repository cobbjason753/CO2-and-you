import { claimHousekeeping, runHousekeeping } from '@/lib/housekeeping'
import { env } from '@/lib/env'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Fallback trigger for housekeeping (see lib/housekeeping.ts): normally it runs with the devices'
 * :00 / :30 uploads. Skips the work if that already happened in the last 20 minutes; ?force=1 runs it anyway.
 * Call with  Authorization: Bearer $CRON_SECRET  (Vercel Cron sends this automatically).
 */
export async function GET(req: Request) {
  const secret = env.cronSecret()
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return new Response('unauthorized', { status: 401 })
  const force = new URL(req.url).searchParams.get('force') === '1'
  if (!(await claimHousekeeping()) && !force) return Response.json({ ok: true, skipped: 'ran in the last 20 minutes' })
  return Response.json({ ok: true, ...(await runHousekeeping()) })
}
