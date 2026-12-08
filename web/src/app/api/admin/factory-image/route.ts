import { requireStaff } from '@/lib/auth'
import { one } from '@/lib/db'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/**
 * The experimental e-ink (2.13" e-paper) build, published by the display-experiment branch's
 * "E-ink test image" workflow to a fixed pre-release. Replaced on every push to that branch.
 */
const EPAPER_FACTORY_URL =
  process.env.EPAPER_FACTORY_URL || 'https://github.com/cobbjason753/CO2-and-you/releases/download/epaper-test/firmware-epaper-factory.bin'

/**
 * Staff only: the factory image (bootloader + partition table + app) for a release, fetched from
 * its GitHub Release and passed to the browser flasher (GitHub's download links don't allow
 * browser requests from other sites). `?v=12` for a release, `?v=epaper` for the e-ink test build.
 */
export async function GET(req: Request) {
  await requireStaff()
  const param = new URL(req.url).searchParams.get('v') ?? ''
  let factoryUrl: string
  let missing: string
  if (param === 'epaper') {
    factoryUrl = EPAPER_FACTORY_URL
    missing = 'The e-ink test build isn’t published yet. Push to the display-experiment branch (its “E-ink test image” workflow publishes it).'
  } else {
    const v = parseInt(param, 10)
    const rel = await one<{ url: string | null }>(`SELECT url FROM firmware_releases WHERE version = $1 AND stage <> 'retired'`, [Number.isFinite(v) ? v : -1])
    if (!rel?.url || !/\/firmware-v\d+\.bin$/.test(rel.url)) return new Response('No factory image for this release', { status: 404 })
    factoryUrl = rel.url.replace(/\.bin$/, '-factory.bin')
    missing = 'This release has no factory image (releases before the factory-image change). Publish a new release.'
  }
  // The e-ink file is replaced in place, so never let a cache hand back an older copy.
  const res = await fetch(factoryUrl, { redirect: 'follow', cache: 'no-store' })
  if (!res.ok) return new Response(missing, { status: 404 })
  const buf = Buffer.from(await res.arrayBuffer())
  // Sanity checks: starts with an ESP image header (0xE9) and has the app at 0x10000.
  if (buf.length < 0x10000 + 1024 || buf[0] !== 0xe9 || buf[0x10000] !== 0xe9) return new Response('Factory image looks wrong', { status: 502 })
  return new Response(new Uint8Array(buf), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(buf.length),
      'Cache-Control': param === 'epaper' ? 'no-store' : 'private, max-age=3600',
      'X-Firmware-Version': param,
    },
  })
}
