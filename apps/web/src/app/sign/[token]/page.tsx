import type { Metadata } from 'next'
import { SignFromLink } from './SignFromLink'

// A client's personal signing link: never indexed, never cached, and the token
// never leaks to another site through the Referer header.
export const metadata: Metadata = {
  title: { absolute: 'Viewing agreement · PropGroup' },
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}
export const dynamic = 'force-dynamic'

export default async function SignPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <SignFromLink token={token} />
}
