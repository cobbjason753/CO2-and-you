import Link from 'next/link'
import { claimSignupStatus } from '@/lib/claim-signup'
import { ActionForm } from '@/components/forms'
import { Field, Input } from '@/components/ui'
import { completeClaimSignup } from '../../actions'

export const metadata = { title: 'Create your account' }

export default async function ClaimSignupPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const t = await claimSignupStatus(token)
  if (!t)
    return (
      <>
        <h1 className="mb-2 text-xl font-bold">This link has expired</h1>
        <p className="text-sm text-muted">Links work once, for 24 hours. If you&apos;ve already created your account, sign in. Otherwise scan the code on your sensor again.</p>
        <Link href="/login" className="mt-4 inline-block font-medium text-brand">Sign in</Link>
      </>
    )
  return (
    <>
      <h1 className="mb-1 text-xl font-bold">Create your account</h1>
      <p className="mb-5 text-sm text-muted">
        Signing up as <b>{t.email}</b>. Your sensor is added when you finish.
      </p>
      <ActionForm action={completeClaimSignup} submit="Create account & add sensor" className="space-y-4 [&_button]:w-full">
        <input type="hidden" name="token" value={token} />
        <input type="email" name="username" value={t.email} autoComplete="username" readOnly hidden />
        <Field label="Your name">
          <Input name="name" defaultValue={t.name} autoComplete="name" />
        </Field>
        <Field label="Password" hint="At least 10 characters.">
          <Input name="password" type="password" autoComplete="new-password" minLength={10} required />
        </Field>
        <Field label="Confirm password">
          <Input name="confirm" type="password" autoComplete="new-password" minLength={10} required />
        </Field>
        <Field label="Which room is the sensor in? (optional)">
          <Input name="room" placeholder="e.g. Bedroom" maxLength={40} />
        </Field>
      </ActionForm>
    </>
  )
}
