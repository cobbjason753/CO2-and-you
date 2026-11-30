import { describe, it, expect } from 'vitest'
import { dewPointC, absoluteHumidity, isHeatingSeason } from '../src/lib/humidity'

describe('humidity maths', () => {
  it('matches standard dew point values', () => {
    expect(dewPointC(20, 50)).toBeCloseTo(9.26, 1) // reference: ~9.3 °C
    expect(dewPointC(25, 60)).toBeCloseTo(16.7, 1)
    expect(dewPointC(21, 100)).toBeCloseTo(21, 1) // saturated: dew point = air temperature
  })
  it('matches standard absolute humidity values', () => {
    expect(absoluteHumidity(20, 50)).toBeCloseTo(8.65, 1) // reference: ~8.6 g/m³
    expect(absoluteHumidity(30, 80)).toBeCloseTo(24.3, 0)
  })
  it('knows heating season by hemisphere', () => {
    const jan = new Date(Date.UTC(2026, 0, 15)), jul = new Date(Date.UTC(2026, 6, 15))
    expect(isHeatingSeason('America/Los_Angeles', jan)).toBe(true)
    expect(isHeatingSeason('America/Los_Angeles', jul)).toBe(false)
    expect(isHeatingSeason('Australia/Sydney', jul)).toBe(true)
    expect(isHeatingSeason('Australia/Sydney', jan)).toBe(false)
  })
})
