'use client'

import { usePathname } from 'next/navigation'
import { ScrollToTop } from './ScrollToTop'

export function ConditionalScrollToTop() {
  const pathname = usePathname()

  // Not on admin routes, nor on a signing link (it sat over the Sign button)
  if (pathname?.startsWith('/admin') || pathname?.startsWith('/sign/')) {
    return null
  }

  return <ScrollToTop />
}
