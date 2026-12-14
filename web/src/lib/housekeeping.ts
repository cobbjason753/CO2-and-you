import { pool, one, q } from '@/lib/db'
import { checkOffline, checkOutdoorAqi, checkCondensation } from '@/lib/alerts'
import { deliverOutbox } from '@/lib/email'
import { sendWeeklyReports } from '@/lib/reports'
import { sendDailyReports } from '@/lib/daily-report'
import { refreshAllOutdoor } from '@/lib/outdoor'

/**
 * Housekeeping: offline alerts, email retries, weekly reports (Mondays from 13:00 UTC), daily
 * reports, outdoor weather and its alerts, cleanup.
 *
 * Billing: Neon bills for every minute the database is awake, and any request keeps it awake for
 * about 5 minutes. Devices (firmware v13+) upload at :00 and :30, so housekeeping rides along with
 * the first upload of each window (see /api/device/readings) instead of waking the database on its
 * own schedule. The GitHub Actions cron is only a fallback for when no device is uploading.
 */
export async function runHousekeeping(now = new Date()) {
  const offline = await checkOffline(pool())
  let reports = 0
  if (now.getUTCDay() === 1 && now.getUTCHours() >= 13) reports = await sendWeeklyReports(now)
  // Daily report: each house once a day, after 7 am in its own time zone.
  const daily = await sendDailyReports(now)
  const emails = await deliverOutbox()
  // Outdoor weather, AQI and forecast (NWS only keeps a week, so store it even if nobody opens History),
  // then the alerts that use them.
  const outdoor = await refreshAllOutdoor()
  const aqi = await checkOutdoorAqi(pool())
  const condensation = await checkCondensation(pool(), now)
  await q(`DELETE FROM sessions WHERE expires_at < now()`)
  await q(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`)
  await q(`DELETE FROM tokens WHERE expires_at < now() - interval '7 days'`)
  return { offline, reports, daily, emails, outdoor, aqi, condensation }
}

/** Claims this half-hour's housekeeping run; false if another request already ran it in the last 20 minutes. */
export async function claimHousekeeping(): Promise<boolean> {
  const row = await one(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ('housekeeping', now(), 1)
     ON CONFLICT (key) DO UPDATE SET window_start = now(), count = rate_limits.count + 1
       WHERE rate_limits.window_start < now() - interval '20 minutes'
     RETURNING key`,
  )
  return !!row
}

/** Runs housekeeping if it hasn't run in this window. Never throws: a device upload must not fail for it. */
export async function maybeRunHousekeeping(): Promise<void> {
  try {
    if (await claimHousekeeping()) await runHousekeeping()
  } catch (e) {
    console.error('housekeeping failed', e)
  }
}
