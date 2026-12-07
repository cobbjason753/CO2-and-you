import 'server-only'
import { q, one, tx } from '@/lib/db'
import { sendEmail } from '@/lib/email'
import { stripe } from '@/lib/billing'
import { audit, type Actor } from '@/lib/audit'
import { UserError } from '@/lib/action'

export const normalizeEmail = (s: string) => s.trim().toLowerCase()
export const looksLikeEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) && s.length <= 254

/** Throws a UserError if `email` can't be used as this user's new sign-in address. */
export async function assertEmailAvailable(userId: string, email: string) {
  if (!looksLikeEmail(email)) throw new UserError('Enter a valid email address.')
  const taken = await one<{ id: string }>('SELECT id FROM users WHERE lower(email) = $1', [email])
  if (taken?.id === userId) throw new UserError('That is already your email address.')
  if (taken) throw new UserError('That email address is already used by another account.')
}

/**
 * Switch a user's sign-in email. Records it in the audit log, tells the old address,
 * and updates the Stripe customer so receipts follow. Returns the old address.
 */
export async function applyEmailChange(
  userId: string,
  newEmail: string,
  actor: Actor,
  opts: { via: 'customer' | 'staff'; ip?: string; tokenHash?: string },
): Promise<string> {
  await assertEmailAvailable(userId, newEmail)
  const old = await tx(async (c) => {
    const u = await one<{ email: string }>('SELECT email FROM users WHERE id = $1 FOR UPDATE', [userId], c)
    if (!u) throw new UserError('Unknown user.')
    if (opts.tokenHash) await q('UPDATE tokens SET used_at = now() WHERE id_hash = $1', [opts.tokenHash], c)
    // Any other pending change or password links were sent for the old address.
    await q(`UPDATE tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL AND kind IN ('change_email','reset_password')`, [userId], c)
    try {
      await q('UPDATE users SET email = $2 WHERE id = $1', [userId, newEmail], c)
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new UserError('That email address is already used by another account.')
      throw e
    }
    await audit(actor, 'user.change_email', { type: 'user', id: userId }, { from: u.email, to: newEmail, via: opts.via }, opts.ip ?? '', c)
    return u.email
  })

  await sendEmail(old, 'Your CobSci email address was changed', 'Email address changed', [
    { p: `The email address for your CobSci account was changed from ${old} to ${newEmail}. From now on, sign in with ${newEmail}.` },
    { small: "If you didn't make this change, reply to this email or contact support right away." },
  ], 'email_changed').catch((e) => console.error('email change notice failed', e))

  const sc = await one<{ stripe_customer_id: string | null }>('SELECT stripe_customer_id FROM users WHERE id = $1', [userId])
  if (sc?.stripe_customer_id)
    await stripe()
      ?.customers.update(sc.stripe_customer_id, { email: newEmail })
      .catch((e) => console.error('stripe email update failed', e))
  return old
}
