// Dew point and absolute humidity from the sensor's temperature and relative humidity.
// Shared by server and client code.

/** Dew point in °C (Magnus formula, Sensirion constants; good to ±0.35 °C for -45…60 °C). */
export function dewPointC(tempC: number, rh: number): number {
  const a = 17.62
  const b = 243.12
  const gamma = Math.log(Math.max(rh, 0.1) / 100) + (a * tempC) / (b + tempC)
  return (b * gamma) / (a - gamma)
}

/** Absolute humidity in grams of water per cubic metre of air. */
export function absoluteHumidity(tempC: number, rh: number): number {
  const saturation = 6.112 * Math.exp((17.67 * tempC) / (tempC + 243.5)) // hPa
  return (saturation * rh * 2.1674) / (273.15 + tempC)
}

/**
 * Typical inside surface of a window or outside wall in cold weather. When a room's dew point is
 * above this, water condenses on those surfaces, and mold follows if it happens regularly.
 */
export const COLD_SURFACE_DEW_C = 12 // ≈ 54 °F

/** Northern-hemisphere heating season is Oct–Apr; flipped for southern-hemisphere time zones. */
export function isHeatingSeason(tz: string, when: Date): boolean {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'numeric' }).format(when))
  const southern = /^(Australia|Antarctica|Pacific\/(Auckland|Chatham|Fiji|Noumea|Tongatapu)|America\/(Argentina|Santiago|Sao_Paulo|Montevideo|Asuncion|Punta_Arenas)|Africa\/(Johannesburg|Maputo|Windhoek|Harare|Lusaka))/.test(tz)
  const winterMonths = southern ? [4, 5, 6, 7, 8, 9, 10] : [10, 11, 12, 1, 2, 3, 4]
  return winterMonths.includes(month)
}
