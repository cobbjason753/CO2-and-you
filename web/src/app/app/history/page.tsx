import Link from 'next/link'
import { requireHouse } from '@/lib/houses'
import { houseSeries } from '@/lib/readings'
import { resolveRange, ymdIn } from '@/lib/time'
import { cToF } from '@/lib/units'
import { dewPointC, absoluteHumidity, COLD_SURFACE_DEW_C } from '@/lib/humidity'
import { Card, PageHeader, Empty, Input, Notice, buttonClass, cx } from '@/components/ui'
import { HistoryChart, type ChartSeries } from '@/components/portal/history-chart'
import { houseZip, refreshOutdoorWithin, outdoorSeries, outdoorNow, AQI_BANDS } from '@/lib/outdoor'
import { dryingAdvice } from '@/lib/outdoor-advice'
import { q } from '@/lib/db'
import { env } from '@/lib/env'

export const metadata = { title: 'History' }

type SP = { range?: string; from?: string; to?: string; metric?: string; rooms?: string | string[] }

const METRICS = { co2: 'CO2', temp: 'Temperature', humidity: 'Humidity', dew: 'Dew point', abs: 'Absolute humidity', aqi: 'Outdoor AQI' } as const

const METRIC_NOTES: Partial<Record<keyof typeof METRICS, string>> = {
  aqi: 'The US Air Quality Index from EPA AirNow monitors near your ZIP code: the higher of fine particles (PM2.5) and ozone. Under 50 is good; over 100 (the red dashed line, when the chart reaches it) is unhealthy for sensitive groups. When it\u2019s high, airing out a room trades better CO2 for worse particles, so close windows and run a filter if you have one.',
  abs: 'How much water the air actually holds, in grams per cubic metre. Unlike relative humidity it doesn\u2019t change when a room warms up or cools down, so it shows whether moisture is really being added (showers, cooking, drying laundry) or removed (ventilation).',
}

export default async function HistoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams
  const { house, user } = await requireHouse()
  const { range, from, to } = resolveRange(sp, house.timezone)
  const metric = (sp.metric && sp.metric in METRICS ? sp.metric : 'co2') as keyof typeof METRICS
  const { series, bucket } = await houseSeries(house.id, from, to)
  const zip = await houseZip(house.id)
  const wantsOutside = metric !== 'co2'
  if (zip && wantsOutside && to.getTime() > Date.now() - 8 * 86400_000) await refreshOutdoorWithin(zip, 4000)
  const outside = zip && wantsOutside ? await outdoorSeries(zip, from, to) : []

  // Humidity tabs: would airing out right now dry the home or add moisture?
  let drying: ReturnType<typeof dryingAdvice> | null = null
  if (zip && (metric === 'humidity' || metric === 'abs')) {
    const now = await outdoorNow(zip)
    const rooms = await q<{ t: number; rh: number }>(
      `SELECT last_temp_c AS t, last_humidity AS rh FROM devices
        WHERE house_id = $1 AND last_reading_at > now() - interval '1 hour' AND last_temp_c IS NOT NULL AND last_humidity IS NOT NULL`,
      [house.id],
    )
    if (now?.temp_c != null && now.humidity != null && rooms.length) {
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
      drying = dryingAdvice(avg(rooms.map((r) => absoluteHumidity(r.t, r.rh))), absoluteHumidity(now.temp_c, now.humidity), avg(rooms.map((r) => r.rh)))
    }
  }
  const picked = sp.rooms ? new Set([sp.rooms].flat()) : null
  const shown = series.filter((s) => !picked || picked.has(s.key))

  const tempOut = (c: number) => (user.temp_unit === 'F' ? cToF(c) : c)
  const unit = metric === 'aqi' ? 'AQI' : metric === 'co2' ? 'ppm' : metric === 'humidity' ? '%' : metric === 'abs' ? 'g/m³' : `°${user.temp_unit}`
  const valueOf = (p: { co2: number; temp_c: number; humidity: number }) =>
    metric === 'co2'
      ? p.co2
      : metric === 'humidity'
        ? p.humidity
        : metric === 'dew'
          ? tempOut(dewPointC(p.temp_c, p.humidity))
          : metric === 'abs'
            ? absoluteHumidity(p.temp_c, p.humidity)
            : tempOut(p.temp_c)
  const roomLines: ChartSeries[] = shown.map((s) => ({
    name: s.name,
    points: s.points.map((p) => [p.t, valueOf(p)]),
  }))
  const outsideValue = (o: (typeof outside)[number]) =>
    metric === 'aqi'
      ? o.aqi
      : metric === 'dew'
        ? o.dew_c == null ? null : tempOut(o.dew_c)
        : metric === 'abs'
          ? o.temp_c == null || o.humidity == null ? null : absoluteHumidity(o.temp_c, o.humidity)
          : metric === 'temp'
            ? o.temp_c == null ? null : tempOut(o.temp_c)
            : null // relative humidity outside isn't comparable with inside: the advice below covers it
  const outsidePoints = outside.flatMap((o) => {
    const v = outsideValue(o)
    return v == null ? [] : [[o.t, Math.round(v * 10) / 10] as [number, number]]
  })
  const outsideLine: ChartSeries[] = outsidePoints.length ? [{ name: metric === 'aqi' ? 'Outdoor AQI' : 'Outside', points: outsidePoints, outside: metric !== 'aqi' }] : []
  const chart: ChartSeries[] = metric === 'aqi' ? outsideLine : [...roomLines, ...outsideLine]

  const stats = shown.map((s) => {
    const vals = s.points.map((p) => p.co2)
    const avg = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null
    return { name: s.name, avg, max: vals.length ? Math.max(...vals) : null }
  })

  const qs = (patch: Partial<SP>) => {
    const p = new URLSearchParams()
    const merged = { ...sp, ...patch }
    for (const [k, v] of Object.entries(merged)) for (const x of [v ?? []].flat()) if (x) p.append(k, String(x))
    return `?${p.toString()}`
  }
  const fromYmd = ymdIn(from, house.timezone)
  const toYmd = ymdIn(new Date(to.getTime() - 61_000), house.timezone)
  const exportHref = `/app/history/export?from=${fromYmd}&to=${toYmd}`

  return (
    <div className="space-y-4">
      <PageHeader
        title="History"
        sub={`${house.name} · averaged every ${bucket} · times in ${house.timezone.replace('_', ' ')}`}
        action={
          <a href={exportHref} className={buttonClass('secondary', 'sm')} download>
            Export CSV
          </a>
        }
      />

      <div className="flex flex-wrap gap-2">
        {(['day', 'week', 'month'] as const).map((r) => (
          <Link key={r} href={qs({ range: r, from: undefined, to: undefined })} className={cx(buttonClass(range === r ? 'primary' : 'secondary', 'sm'))}>
            {r === 'day' ? '24 hours' : r === 'week' ? '7 days' : '30 days'}
          </Link>
        ))}
        <details className="group" open={range === 'custom'}>
          <summary className={cx(buttonClass(range === 'custom' ? 'primary' : 'secondary', 'sm'), 'cursor-pointer list-none')}>Custom</summary>
          <form className="mt-2 flex flex-wrap items-end gap-2 rounded-xl border border-line bg-surface p-3">
            <input type="hidden" name="range" value="custom" />
            <input type="hidden" name="metric" value={metric} />
            <label className="text-sm">
              From <Input type="date" name="from" defaultValue={fromYmd} required />
            </label>
            <label className="text-sm">
              To <Input type="date" name="to" defaultValue={toYmd} required />
            </label>
            <button className={buttonClass('primary', 'sm')}>Show</button>
          </form>
        </details>
      </div>

      <div className="flex gap-1 overflow-x-auto rounded-xl border border-line bg-surface p-1 text-sm" role="tablist">
        {Object.entries(METRICS).map(([k, label]) => (
          <Link key={k} href={qs({ metric: k })} role="tab" aria-selected={metric === k} className={cx('flex-1 whitespace-nowrap rounded-lg px-3 py-2 text-center font-medium', metric === k ? 'bg-brand-soft text-brand' : 'text-muted')}>
            {label}
          </Link>
        ))}
      </div>

      {drying && (
        <Notice tone={drying.tone === 'warn' ? 'warn' : drying.tone === 'good' ? 'ok' : 'info'}>
          <b>Right now:</b> {drying.text}
        </Notice>
      )}

      {metric === 'aqi' && chart.length === 0 ? (
        <Empty title="No outdoor air quality yet">
          {!zip ? (
            <>Add your ZIP code under <Link href="/app/devices#location" className="font-semibold text-brand">Settings</Link> to see air quality where you live.</>
          ) : !env.airnowKey() ? (
            'Outdoor air quality isn\u2019t switched on yet.'
          ) : (
            'No AirNow monitor near your ZIP code reported in this period. Outdoor data starts from when it was first loaded, up to 7 days back.'
          )}
        </Empty>
      ) : series.length === 0 && metric !== 'aqi' ? (
        <Empty title="No readings in this period">Sensors measure every 5 minutes and upload on the hour and half hour once they&apos;re on WiFi.</Empty>
      ) : (
        <Card>
          <HistoryChart
            series={chart}
            unit={unit}
            tz={house.timezone}
            refLine={metric === 'co2' ? 1000 : metric === 'aqi' ? 100 : metric === 'dew' ? Math.round(tempOut(COLD_SURFACE_DEW_C)) : undefined}
          />
          {METRIC_NOTES[metric] && <p className="mt-2 text-xs text-muted">{METRIC_NOTES[metric]}</p>}
          {metric === 'dew' && (
            <p className="mt-2 text-xs text-muted">
              <b>Dew point</b> is the temperature at which moisture in the air turns into water. The higher it is, the more moisture the air holds.{' '}
              <b>Red dashed line:</b> a typical cold-window surface temperature (about {Math.round(tempOut(COLD_SURFACE_DEW_C))}°{user.temp_unit}). If a room&apos;s line rises above it,
              condensation can form on windows and outside walls, which can lead to mold.
              {outsideLine.length > 0 && (
                <>
                  {' '}
                  <b>Gray dashed line:</b> the outdoor dew point, from the nearest National Weather Service station (hourly).
                </>
              )}
            </p>
          )}
          {metric === 'aqi' && (
            <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
              {AQI_BANDS.map((b, i) => (
                <span key={b.label} className="flex items-center gap-1">
                  <span className="inline-block size-2 rounded-full" style={{ background: b.color }} />
                  {b.label} {i === 0 ? '0–50' : b.max === Infinity ? '301+' : `${AQI_BANDS[i - 1].max + 1}–${b.max}`}
                </span>
              ))}
            </p>
          )}
          {(metric === 'temp' || metric === 'abs' || (metric === 'dew' && !outsideLine.length)) && (
            <p className="mt-2 text-xs text-muted">
              {outsideLine.length
                ? 'Gray dashed line: outside, from the nearest National Weather Service station to your ZIP code (hourly).'
                : zip
                  ? 'No outside readings for this period yet. They\u2019re kept from when your area was first loaded, up to 7 days back.'
                  : <>Add your ZIP code under <Link href="/app/devices#location" className="text-brand">Settings</Link> to see the outside {metric === 'dew' ? 'dew point' : metric === 'abs' ? 'absolute humidity' : 'temperature'} here.</>}
            </p>
          )}
          {metric !== 'aqi' && (
            <form className="mt-4 border-t border-line pt-3">
              <input type="hidden" name="range" value={range} />
              <input type="hidden" name="metric" value={metric} />
              {range === 'custom' && (
                <>
                  <input type="hidden" name="from" value={fromYmd} />
                  <input type="hidden" name="to" value={toYmd} />
                </>
              )}
              <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Rooms on chart</legend>
                {series.map((s) => (
                  <label key={s.key} className="flex items-center gap-1.5">
                    <input type="checkbox" name="rooms" value={s.key} defaultChecked={!picked || picked.has(s.key)} className="size-4 accent-[var(--brand)]" />
                    {s.name}
                  </label>
                ))}
                <button className={buttonClass('secondary', 'sm')}>Update</button>
              </fieldset>
            </form>
          )}
        </Card>
      )}

      {stats.length > 0 && (
        <Card title="CO2 in this period">
          <ul className="divide-y divide-line text-sm">
            {stats.map((s) => (
              <li key={s.name} className="flex justify-between py-2 tabular">
                <span>{s.name}</span>
                <span className="text-muted">
                  avg <b className="text-ink">{s.avg ?? '—'}</b> · peak <b className="text-ink">{s.max ?? '—'}</b> ppm
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
