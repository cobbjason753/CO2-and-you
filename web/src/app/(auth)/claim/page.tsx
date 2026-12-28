import { redirect } from 'next/navigation'
import { getAuth } from '@/lib/auth'
import { claimTarget, claimSignInPath } from '@/lib/claim-signup'
import { ActionForm } from '@/components/forms'
import { Field, Input, LinkButton } from '@/components/ui'
import { claimSignup } from '../actions'

export const metadata = { title: 'Add your sensor' }

/**
 * Target of the QR codes on the device label (https://<app>/claim?code=XXXX-XXXX-XXXX) and, through
 * /C/<code>, on the sensor's screen. Signed in: straight to adding it. Otherwise: sign up or sign in.
 */
export default async function ClaimPage({ searchParams }: { searchParams: Promise<{ code?: string | string[] }> }) {
  const sp = await searchParams
  const code = (typeof sp.code === 'string' ? sp.code : '').slice(0, 20)
  if (await getAuth()) redirect(claimTarget(code))
  return (
    <>
      <h1 className="mb-1 text-xl font-bold">Add your sensor</h1>
      <p className="mb-5 text-sm text-muted">New to CobSci? Enter your email and we&apos;ll send you a link to create your account. Your sensor is added to it.</p>
      <ActionForm action={claimSignup} submit="Email me a link" className="space-y-4 [&_button]:w-full">
        <Field label="Claim code" hint="On the sensor's screen or its label.">
          <Input name="code" defaultValue={code} placeholder="XXXX-XXXX" autoCapitalize="characters" autoComplete="off" maxLength={20} required className="font-mono tracking-wider" />
        </Field>
        <Field label="Email">
          <Input name="email" type="email" autoComplete="email" required />
        </Field>
      </ActionForm>
      <div className="mt-6 border-t border-line pt-5">
        <p className="mb-3 text-center text-sm text-muted">Already have an account?</p>
        <LinkButton href={claimSignInPath(code)} kind="secondary" className="w-full">Sign in to add it</LinkButton>
      </div>
    </>
  )
}
