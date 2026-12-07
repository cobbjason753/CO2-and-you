'use client'

import { useEffect, useRef, useState } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'

/** `outside`: outdoor weather or air quality, drawn as a dashed grey line that joins across gaps (it's hourly). */
export type ChartSeries = { name: string; points: [number, number][]; outside?: boolean }

// Distinguishable in light and dark, colour-blind friendly order.
const PALETTE = ['#0f766e', '#7c3aed', '#ea580c', '#2563eb', '#db2777', '#65a30d', '#0891b2', '#a16207']

export function HistoryChart({ series, unit, tz, refLine }: { series: ChartSeries[]; unit: string; tz: string; refLine?: number }) {
  const el = useRef<HTMLDivElement>(null)
  const plotRef = useRef<uPlot | null>(null)
  const fullX = useRef<{ min: number; max: number } | null>(null)
  const [zoomed, setZoomed] = useState(false)
  useEffect(() => {
    if (!el.current || series.length === 0) return
    setZoomed(false)
    // uPlot wants one shared x axis: merge timestamps, null where a room has no bucket.
    const xs = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b)
    const idx = new Map(xs.map((x, i) => [x, i]))
    const ys = series.map((s) => {
      const arr: (number | null)[] = new Array(xs.length).fill(null)
      for (const [t, v] of s.points) arr[idx.get(t)!] = v
      return arr
    })
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
    const axis = { stroke: dark ? '#94a3b8' : '#64748b', grid: { stroke: dark ? '#1e293b' : '#e2e8f0', width: 1 }, ticks: { show: false } }
    const opts: uPlot.Options = {
      width: el.current.clientWidth,
      height: Math.max(260, Math.min(420, el.current.clientWidth * 0.55)),
      tzDate: (ts) => uPlot.tzDate(new Date(ts * 1e3), tz),
      scales: { x: { time: true } },
      legend: { live: true },
      cursor: { drag: { x: true, y: false } },
      axes: [axis, { ...axis, size: 52, values: (_u, vals) => vals.map((v) => `${v}`) }],
      series: [
        {},
        ...series.map((s, i) => ({
          label: s.name,
          stroke: s.outside ? (dark ? '#cbd5e1' : '#475569') : PALETTE[i % PALETTE.length],
          width: 2,
          dash: s.outside ? [6, 4] : undefined,
          // Room lines break where a sensor was offline; the hourly outdoor line joins the room timestamps in between.
          spanGaps: !!s.outside,
          value: (_u: uPlot, v: number | null) => (v == null ? '—' : `${Math.round(v * 10) / 10} ${unit}`),
        })),
      ],
      hooks: {
        // Show "Zoom out" whenever a drag has narrowed the x range.
        setScale: [
          (u: uPlot, key: string) => {
            if (key !== 'x' || !fullX.current) return
            const { min, max } = u.scales.x
            setZoomed(min != null && max != null && (min > fullX.current.min + 1 || max < fullX.current.max - 1))
          },
        ],
        ...(refLine
          ? {
              draw: [
                (u: uPlot) => {
                  const y = u.valToPos(refLine, 'y', true)
                  if (y < u.bbox.top || y > u.bbox.top + u.bbox.height) return
                  const ctx = u.ctx
                  ctx.save()
                  ctx.strokeStyle = 'rgba(220,38,38,0.5)'
                  ctx.setLineDash([6, 4])
                  ctx.beginPath()
                  ctx.moveTo(u.bbox.left, y)
                  ctx.lineTo(u.bbox.left + u.bbox.width, y)
                  ctx.stroke()
                  ctx.restore()
                },
              ],
            }
          : {}),
      },
    }
    const xSecs = xs.map((x) => x / 1000)
    fullX.current = { min: xSecs[0], max: xSecs[xSecs.length - 1] }
    const plot = new uPlot(opts, [xSecs, ...ys] as uPlot.AlignedData, el.current)
    const ro = new ResizeObserver(() => plot.setSize({ width: el.current!.clientWidth, height: Math.max(260, Math.min(420, el.current!.clientWidth * 0.55)) }))
    ro.observe(el.current)
    plotRef.current = plot
    return () => {
      plotRef.current = null
      ro.disconnect()
      plot.destroy()
    }
  }, [series, unit, tz, refLine])
  const resetZoom = () => {
    if (plotRef.current && fullX.current) plotRef.current.setScale('x', fullX.current)
  }
  return (
    <div>
      <div className="mb-2 flex min-h-8 items-center justify-end text-xs text-muted">
        {zoomed ? (
          <button type="button" onClick={resetZoom} className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:border-brand/50">
            Zoom out
          </button>
        ) : (
          <span className="hidden sm:inline">Drag across the chart to zoom in</span>
        )}
      </div>
      <div ref={el} className="history-chart w-full [&_.u-legend]:text-sm [&_.u-legend]:text-ink" />
    </div>
  )
}
