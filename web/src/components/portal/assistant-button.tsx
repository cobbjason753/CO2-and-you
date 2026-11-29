'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

/** Floating "Ask for help" button on portal pages (hidden on the chat itself). */
export function AssistantButton() {
  const path = usePathname()
  if (path.startsWith('/app/assistant')) return null
  return (
    <Link
      href="/app/assistant"
      className="no-print fixed right-4 bottom-20 z-30 flex items-center gap-2 rounded-full bg-brand p-3.5 sm:px-4 sm:py-3 text-sm font-semibold text-brand-ink shadow-lg hover:opacity-90 md:bottom-6"
      aria-label="Ask the help assistant"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
      </svg>
      <span className="hidden sm:inline">Ask for help</span>
    </Link>
  )
}
