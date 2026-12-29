/** First firmware that shows a claim code on the e-ink screen. */
export const CLAIM_CODE_FROM_FW = 15

export type UnclaimedDevice = {
  status: string
  test_result: string | null
  has_secret: boolean
  fw_version: number | null
  screen: string | null
  last_seen_at: Date | null
  ingest_errors: number
  last_error: string | null
}

/** Why an unclaimed sensor isn't showing a claim code and what to do about it, most basic problem first. */
export function claimCodeStatus(d: UnclaimedDevice, now = Date.now()): { showing: boolean; text: string } {
  const no = (text: string) => ({ showing: false, text })
  if (d.status !== 'in_stock') return no(`Marked ${d.status}. Restock it to make it claimable.`)
  if (d.test_result !== 'pass') return no('Failed its factory test. Fix it, then run Flash & register again.')
  if (!d.has_secret) return no('Waiting for it to enroll with a new secret. Unplug it and plug it back in.')
  // ingest_errors goes back to 0 with the next accepted upload, so this is what's wrong right now.
  if (d.ingest_errors > 0) {
    if (d.last_error === 'enroll with a different secret' || d.last_error === 'bad signature')
      return no("Secret doesn't match. If this board was wiped or re-flashed, reset its secret.")
    return no(`Uploads refused: ${d.last_error ?? 'unknown error'}.`)
  }
  if (d.screen?.startsWith('oled')) return no("Its OLED screen can't show a code. Use the code on its label.")
  if ((d.fw_version ?? 0) < CLAIM_CODE_FROM_FW)
    return no(`Needs firmware v${CLAIM_CODE_FROM_FW} (has ${d.fw_version != null ? `v${d.fw_version}` : 'an unknown version'}). It updates itself when it checks in.`)
  if (!d.last_seen_at || now - d.last_seen_at.getTime() > 3600_000) return no('Offline. It gets a new code when it checks in again.')
  return { showing: true, text: 'Showing its claim code' }
}
