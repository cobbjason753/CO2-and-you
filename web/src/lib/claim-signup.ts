import 'server-only'
import { q, one, tx } from '@/lib/db'
import { hashClaimCode, hashPassword, randomToken, sha256 } from '@/lib/crypto'
import { addClaimedDevice } from '@/lib/devices'
import { deviceShowingCode } from '@/lib/screen-codes'
import { createHouse } from '@/lib/houses-core'
import { rateLimit } from '@/lib/ratelimit'
import { sendEmail } from '@/lib/email'
import { normalizeEmail, looksLikeEmail } from '@/lib/email-change'
import { UserError } from '@/lib/action'
import { audit } from '@/lib/audit'
import { env } from '@/lib/env'

/**
 * Scanning a claim code without an account:
 *   1. startClaimSignup: a working code plus an email address -> a link goes to that address.
 *   2. finishClaimSignup: the link -> account, house and sensor in one go.
 *
 * Nothing is created until the link is opened. Orders and invites are matched to accounts by email
 * address, so an account must never exist for an address its owner hasn't confirmed.
 */

const NO_MATCH = "That code didn't match a sensor. Codes on the sensor's screen change daily, so check it still shows the same one."
const TAKEN = "This link can't add the sensor any more, usually because it was added to a house in the meantime. If someone at home added it, ask them to invite you. Otherwise scan its code again."

/** Where a signed-in customer adds the sensor. */
export const claimTarget = (code: string) => `/app/devices?code=${encodeURIComponent(code.slice(0, 20))}#claim`
export const claimSignInPath = (code: string) => `/login?next=${encodeURIComponent(claimTarget(code))}`

/** Emails the link. The reply never says whether the address already has an account. */
export async function startClaimSignup(rawEmail: string, code: string, ip: string): Promise<string> {
  const email = normalizeEmail(rawEmail)
  if (!looksLikeEmail(email)) throw new UserError('Enter a valid email address.')
  if (!(await rateLimit(`claim-signup-ip:${ip}`, 20, 3600))) throw new UserError('Too many attempts. Try again in an hour.')

  // Email only goes out to someone holding a real code, so this form can't be used to spam people.
  const showing = await deviceShowingCode(code)
  const d = await one<{ id: string; house_id: string | null; status: string; test_result: string; claim_used_at: Date | null }>(
    `SELECT id, house_id, status, test_result, claim_used_at FROM devices
      WHERE CASE WHEN $2::text IS NULL THEN claim_code_hash = $1 ELSE id = $2 END`,
    [hashClaimCode(code), showing],
  )
  if (!d) throw new UserError(NO_MATCH)
  if (!d.house_id) {
    if (d.claim_used_at && !showing) throw new UserError(NO_MATCH)
    if (d.status !== 'in_stock' || d.test_result !== 'pass') throw new UserError("This sensor can't be added. Please contact support.")
  }
  if (!(await rateLimit(`claim-signup:${email}`, 5, 3600))) throw new UserError('Too many attempts. Try again in an hour.')

  const user = await one<{ id: string; password_hash: string | null }>('SELECT id, password_hash FROM users WHERE lower(email) = $1', [email])
  if (d.house_id) {
    // Usually a sensor ordered from us (linked when it shipped) whose welcome email was missed.
    const member = user && (await one('SELECT 1 FROM house_members WHERE house_id = $1 AND user_id = $2', [d.house_id, user.id]))
    if (member) await sendAccessLink(user, email)
    return `This sensor is already linked to a house. If that house uses ${email}, we've just emailed you a link to get in. Otherwise try the email it was ordered with, or ask the person who set it up to invite you.`
  }

  if (user?.password_hash) {
    await sendEmail(email, 'Add your CO2 & You sensor', 'You already have an account', [
      { p: 'Someone (hopefully you) scanned the claim code on a CO2 & You sensor and entered this email address. You already have a CobSci account, so just sign in to add the sensor.' },
      { button: { label: 'Sign in and add it', url: `${env.appUrl()}${claimSignInPath(code)}` } },
      { small: "If this wasn't you, you can ignore this email." },
    ], 'claim_signin')
  } else {
    const raw = randomToken(32)
    // The sensor is remembered rather than the code, because the code on its screen may be replaced
    // before the email is opened. Label codes are checked again in case staff reissue the label.
    await q(
      `INSERT INTO tokens (id_hash, kind, email, data, expires_at) VALUES ($1,'claim_signup',$2,$3, now() + interval '24 hours')`,
      [sha256(raw), email, JSON.stringify({ device_id: d.id, label_hash: showing ? null : hashClaimCode(code) })],
    )
    await sendEmail(email, 'Finish setting up your CO2 & You sensor', 'Create your CobSci account', [
      { p: 'Confirm your email address and choose a password. Your sensor is added to your account at the same time.' },
      { button: { label: 'Create my account', url: `${env.appUrl()}/claim/${raw}` } },
      { small: "This link works once, for 24 hours. If you didn't scan a sensor's claim code, you can ignore this email." },
    ], 'claim_signup')
  }
  return `Check your email. We sent a link to ${email} to finish adding your sensor. It works for 24 hours.`
}

async function sendAccessLink(user: { id: string; password_hash: string | null }, email: string) {
  let url = `${env.appUrl()}/login`
  if (!user.password_hash) {
    const raw = randomToken(32)
    await q(`INSERT INTO tokens (id_hash, kind, user_id, expires_at) VALUES ($1,'set_password',$2, now() + interval '24 hours')`, [sha256(raw), user.id])
    url = `${env.appUrl()}/set-password/${raw}`
  }
  await sendEmail(email, 'Your CO2 & You sensor is ready', 'Your sensor is already in your account', [
    { p: "Someone (hopefully you) scanned the claim code on your sensor. It's already linked to your account, so there's nothing to add." },
    { button: { label: user.password_hash ? 'Sign in' : 'Set your password', url } },
    { small: "If this wasn't you, you can ignore this email." },
  ], 'claim_signin')
}

const OPEN_TOKEN = `kind = 'claim_signup' AND used_at IS NULL AND expires_at > now()`

/** What the link's page needs, or null if the link is used, expired or wrong. */
export async function claimSignupStatus(raw: string): Promise<{ email: string; name: string } | null> {
  return one<{ email: string; name: string }>(
    `SELECT t.email, coalesce(u.name, '') AS name FROM tokens t LEFT JOIN users u ON lower(u.email) = t.email
      WHERE t.id_hash = $1 AND t.${OPEN_TOKEN}`,
    [sha256(raw)],
  )
}

/** Creates the account (or activates a pending one) and adds the sensor. All or nothing. */
export async function finishClaimSignup(
  raw: string,
  input: { name: string; password: string; room: string },
  ip = '',
): Promise<{ userId: string; houseId: string; mfa: boolean }> {
  const hash = await hashPassword(input.password)
  return tx(async (c) => {
    const t = await one<{ id_hash: string; email: string; data: { device_id: string; label_hash: string | null }; created_at: Date }>(
      `SELECT id_hash, email, data, created_at FROM tokens WHERE id_hash = $1 AND ${OPEN_TOKEN} FOR UPDATE`,
      [sha256(raw)],
      c,
    )
    if (!t) throw new UserError('This link has expired or was already used. Scan the code on your sensor again.')

    // Still free, and nobody has owned it since the link was sent (a former owner's link must not work).
    const free = await one(
      `SELECT d.id FROM devices d
        WHERE d.id = $1 AND d.house_id IS NULL AND d.status = 'in_stock' AND d.test_result = 'pass'
          AND ($2::text IS NULL OR d.claim_code_hash = $2)
          AND NOT EXISTS (SELECT 1 FROM device_assignments a JOIN tokens k ON k.id_hash = $3
                           WHERE a.device_id = d.id AND (a.ended_at IS NULL OR a.ended_at >= k.created_at))
        FOR UPDATE OF d`,
      [t.data.device_id, t.data.label_hash, t.id_hash],
      c,
    )
    if (!free) throw new UserError(TAKEN)

    // A new address, or a pending account (ordered or invited, never set a password). ON CONFLICT also
    // settles two links for one address being used at the same moment.
    const user = await one<{ id: string; totp_enabled: boolean }>(
      `INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (lower(email)) DO UPDATE SET password_hash = $3, name = CASE WHEN $2 <> '' THEN $2 ELSE users.name END
         WHERE users.password_hash IS NULL
       RETURNING id, totp_enabled`,
      [t.email, input.name, hash],
      c,
    )
    if (!user) throw new UserError('You already have an account with this email. Sign in, then add the sensor with its claim code.')

    const owned = await one<{ house_id: string }>(
      `SELECT house_id FROM house_members WHERE user_id = $1 AND role = 'owner' ORDER BY created_at LIMIT 1`,
      [user.id],
      c,
    )
    const houseId = owned?.house_id ?? (await createHouse(c, user.id))
    await addClaimedDevice(c, t.data.device_id, houseId, input.room)
    await q('UPDATE tokens SET used_at = now() WHERE id_hash = $1', [t.id_hash], c)
    await audit({ id: user.id, email: t.email }, 'device.claim', { type: 'device', id: t.data.device_id }, { house: houseId, via: 'signup' }, ip, c)
    return { userId: user.id, houseId, mfa: user.totp_enabled }
  })
}
