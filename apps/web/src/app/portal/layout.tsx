import type { Metadata } from 'next'
import { PortalLayoutClient } from '@/components/portal/PortalLayoutClient'

export const metadata: Metadata = {
  title: { default: 'My account', template: '%s · PropGroup' },
  robots: { index: false, follow: false },
}

// Force dynamic rendering for all portal pages
export const dynamic = 'force-dynamic'
export const revalidate = 0

export default function PortalLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <PortalLayoutClient>{children}</PortalLayoutClient>
}
