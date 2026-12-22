import { q, one } from './db'
import { decrypt, encrypt, hashClaimCode, randomB32 } from './crypto'

// A code works for 24 h. It is replaced at a check-in once it is 22 h old, so the code on the
// glass of a connected sensor (one check-in per half hour) always has over an hour left.
const VALID_HOURS = 24
const RENEW_HOURS = 22

// Only a unit that could be claimed right now, and only a code made since its last owner let it
// go, so a previous owner's photo of the screen is useless.
const USABLE = `d.house_id IS NULL AND d.status = 'in_stock' AND d.test_result = 'pass'
  AND NOT EXISTS (SELECT 1 FROM device_assignments a WHERE a.device_id = d.id AND (a.ended_at IS NULL OR a.ended_at >= s.created_at))`

/** The 8-character code an unclaimed sensor should show ("7KQ2M9XD"), or "" if it can't be claimed. */
export async function screenCodeFor(deviceId: string): Promise<string> {
  const current = await one<{ code_enc: string }>(
    `SELECT s.code_enc FROM screen_codes s JOIN devices d ON d.id = s.device_id
      WHERE d.id = $1 AND s.created_at > now() - make_interval(hours => $2) AND ${USABLE}`,
    [deviceId, RENEW_HOURS],
  )
  if (current) return decrypt(current.code_enc)
  const code = randomB32(8)
  const saved = await one(
    `INSERT INTO screen_codes (device_id, code_hash, code_enc)
     SELECT id, $2, $3 FROM devices WHERE id = $1 AND house_id IS NULL AND status = 'in_stock' AND test_result = 'pass'
     ON CONFLICT (device_id) DO UPDATE SET code_hash = $2, code_enc = $3, created_at = now()
     RETURNING device_id`,
    [deviceId, hashClaimCode(code), encrypt(code)],
  )
  return saved ? code : ''
}

/** Which sensor is showing this code, or null. Forgiving, so label codes still work before migration 011 has run. */
export async function deviceShowingCode(code: string): Promise<string | null> {
  try {
    const rows = await q<{ device_id: string }>(
      `SELECT s.device_id FROM screen_codes s JOIN devices d ON d.id = s.device_id
        WHERE s.code_hash = $1 AND s.created_at > now() - make_interval(hours => $2) AND ${USABLE}`,
      [hashClaimCode(code), VALID_HOURS],
    )
    return rows[0]?.device_id ?? null
  } catch (e) {
    console.warn('screen codes unavailable (run migration 011?)', (e as Error)?.message)
    return null
  }
}
