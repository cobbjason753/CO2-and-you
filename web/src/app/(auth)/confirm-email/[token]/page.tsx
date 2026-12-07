import Link from 'next/link'
import { ActionForm } from '@/components/forms'
import { one } from '@/lib/db'
import { sha256 } from '@/lib/crypto'
import { confirmEmailChange } from '../../actions'

export const metadata = { title: 'Confirm new email' }

export default async function ConfirmEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  // Confirm with a button, not on page load: mail scanners open links before people do.
  const t = await one<{ email: string; current: string }>(
    `SELECT t.email, u.email AS current FROM tokens t JOIN users u ON u.id = t.user_id
      WHERE t.id_hash = $1 AND t.kind = 'change_email' AND t.used_at IS NULL AND t.expires_at > now()`,
    [sha256(token)],
  )
  if (!t)
    return (
      <>
        <h1 className="mb-2 text-xl font-bold">This link has expired</h1>
        <p className="text-sm text-muted">
          It may already have been used. You can ask for a new one from your <Link href="/app/account" className="text-brand">Account</Link> page.
        </p>
      </>
    )
  return (
    <>
      <h1 className="mb-1 text-xl font-bold">Confirm your new email</h1>
      <p className="mb-5 text-sm text-muted">
        Change your CobSci sign-in email from <b>{t.current}</b> to <b>{t.email}</b>?
      </p>
      <ActionForm action={confirmEmailChange} submit="Confirm new email" className="space-y-4 [&_button]:w-full">
        <input type="hidden" name="token" value={token} />
      </ActionForm>
      <p className="mt-4 text-center text-sm">
        <Link href="/app/account" className="text-brand">Go to your account</Link>
      </p>
    </>
  )
}
