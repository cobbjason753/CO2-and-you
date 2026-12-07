// Advice that depends on outdoor conditions. Pure functions, shared by alerts, emails and pages.
import { cToF } from './units'

export type TempUnit = 'F' | 'C'
export const tempTxt = (c: number, unit: TempUnit) => `${Math.round(unit === 'F' ? cToF(c) : c)}°${unit}`

/** AQI at or above this: don't recommend opening windows. */
export const AQI_SENSITIVE = 101
export const AQI_UNHEALTHY = 151

/**
 * What to do about high CO2, given the latest outdoor reading near the house (either value may be missing).
 * The usual advice is "open a window", which is wrong during smoke or high ozone.
 */
export function ventilationAdvice(o: { temp_c: number | null; aqi: number | null } | null, unit: TempUnit): string {
  const aqi = o?.aqi ?? null
  const t = o?.temp_c ?? null
  if (aqi != null && aqi >= AQI_UNHEALTHY)
    return `Outdoor air near you is unhealthy right now (AQI ${aqi}), so keep windows closed. Run your HVAC fan with a good filter, an air purifier, or your ventilation system on recirculate, and keep the kitchen and bathroom fans short. If you can, spend time in a less crowded room.`
  if (aqi != null && aqi >= AQI_SENSITIVE)
    return `Outdoor air is unhealthy for sensitive groups right now (AQI ${aqi}). Open a window only briefly, or use your ventilation system instead, especially if anyone at home has asthma or a heart or lung condition.`
  if (t != null && (t <= -5 || t >= 32))
    return `It's ${tempTxt(t, unit)} outside${aqi != null ? ` and air quality is good (AQI ${aqi})` : ''}. Opening a window wide for 5–10 minutes clears CO2 faster, and loses less ${t <= -5 ? 'heat' : 'cool air'}, than leaving one cracked for hours. A ventilation system or exhaust fan works too.`
  if (aqi != null && t != null)
    return `Outside it's ${tempTxt(t, unit)} and air quality is good (AQI ${aqi}), so it's a fine time to open a window or door. That usually brings CO2 down within minutes.`
  return 'Opening a window or door, or running ventilation, usually brings it down within minutes.'
}

/**
 * Rough inside-surface temperature of an ordinary double-pane window, near its edges where condensation starts.
 * Steady-state heat flow: about 45% of the indoor–outdoor difference is lost across the inside surface film.
 * (A single pane is colder still; good triple glazing warmer.)
 */
export const WINDOW_FACTOR = 0.45
export const windowSurfaceC = (indoorC: number, outdoorC: number) => indoorC - WINDOW_FACTOR * (indoorC - outdoorC)

/** Condensation is likely when the room's dew point reaches the window's surface temperature. */
export function condensationRisk(indoorC: number, dewC: number, outdoorLowC: number) {
  const surface = windowSurfaceC(indoorC, outdoorLowC)
  return { surface, risk: outdoorLowC < indoorC - 5 && dewC >= surface, margin: dewC - surface }
}

/**
 * Will airing out dry the home or add moisture? Compares how much water the air actually holds (g/m³),
 * which doesn't change when outdoor air warms up indoors.
 */
export function dryingAdvice(indoorAbs: number, outdoorAbs: number, indoorRh: number | null): { tone: 'good' | 'warn' | 'info'; text: string } {
  const diff = indoorAbs - outdoorAbs
  const nums = `inside ${indoorAbs.toFixed(1)} g/m³, outside ${outdoorAbs.toFixed(1)} g/m³`
  if (indoorRh != null && indoorRh < 30 && diff > 1)
    return {
      tone: 'info',
      text: `The air inside is dry (${Math.round(indoorRh)}%) because the outdoor air coming in holds little water (${nums}). Airing out makes it drier still. Keep ventilation to short bursts and use a humidifier if it's uncomfortable.`,
    }
  if (diff > 1)
    return { tone: 'good', text: `Airing out now will dry your home: the outdoor air holds less water than yours (${nums}).` }
  if (diff < -1)
    return {
      tone: 'warn',
      text: `Airing out now would add moisture: the outdoor air holds more water than yours (${nums}). To lower humidity, use a dehumidifier or air conditioning and keep windows shut.`,
    }
  return { tone: 'info', text: `Indoor and outdoor air hold about the same amount of water (${nums}), so airing out won't change humidity much.` }
}

export const AQI_BANDS = [
  { max: 50, label: 'Good', color: '#16a34a' },
  { max: 100, label: 'Moderate', color: '#ca8a04' },
  { max: 150, label: 'Unhealthy for sensitive groups', color: '#ea580c' },
  { max: 200, label: 'Unhealthy', color: '#dc2626' },
  { max: 300, label: 'Very unhealthy', color: '#9333ea' },
  { max: Infinity, label: 'Hazardous', color: '#7f1d1d' },
] as const
export const aqiBand = (aqi: number) => AQI_BANDS.find((b) => aqi <= b.max)!
