import type { Metadata } from 'next'

// Sign-in, sign-up and reset pages: useful to people, worthless in search.
export const metadata: Metadata = {
  title: { default: 'Sign in', template: '%s · PropGroup' },
  robots: { index: false, follow: true },
}

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return children
}
