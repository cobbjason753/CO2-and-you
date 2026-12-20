// Screen hardware a CO2 & You unit can have. The firmware reports one of these codes in every upload
// (and prints "SCREEN: <code> (...)" at start-up). Must match MODEL_CODES in Dsp_v1_Cloud/display.cpp.
// Add new hardware here when the firmware learns it.

export type ScreenModel = {
  code: string
  label: string
  /** The firmware tells it apart by itself; others must be assigned to the device in Admin. */
  detectable: boolean
  /** Old hardware being phased out (shown on the Fleet page until none are left). */
  retiring?: boolean
}

export const SCREEN_MODELS: ScreenModel[] = [
  { code: 'oled-128x64', label: '0.96″ OLED', detectable: true, retiring: true },
  { code: 'epd-250x122', label: '2.13″ e-ink', detectable: true },
]

const CODE_RE = /^[a-z0-9-]{1,32}$/

/** A screen code as sent by a device, or null if missing/malformed. Codes this site doesn't list yet are kept. */
export function cleanScreenCode(v: unknown): string | null {
  return typeof v === 'string' && CODE_RE.test(v) ? v : null
}

export function isKnownScreen(code: string): boolean {
  return SCREEN_MODELS.some((m) => m.code === code)
}

/** Human label: "2.13″ e-ink", the raw code for unknown models, or a note for firmware that doesn't report it. */
export function screenLabel(code: string | null | undefined): string {
  if (!code) return 'not reported'
  return SCREEN_MODELS.find((m) => m.code === code)?.label ?? code
}
