import type { Metadata } from 'next'
import { AdminLayoutClient } from '@/components/admin/AdminLayoutClient'

// The back office is never indexed. robots.txt only asks crawlers not to
// fetch it; a page they find through a link can still be listed without this.
export const metadata: Metadata = {
  title: { default: 'Back office', template: '%s · PropGroup admin' },
  robots: { index: false, follow: false },
}

// Force dynamic rendering for all admin pages
export const dynamic = 'force-dynamic'
export const revalidate = 0

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <AdminLayoutClient>{children}</AdminLayoutClient>
}
