import { redirect } from 'next/navigation'

/**
 * Target of the QR code on an unclaimed sensor's e-ink screen: HTTPS://APP.COBSCI.COM/C/7KQ2M9XD
 * Short and all capitals on purpose: that keeps the QR small enough to draw large on the panel.
 */
export default async function ScreenCode({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params
  redirect(`/claim?code=${encodeURIComponent(code.slice(0, 20))}`)
}
