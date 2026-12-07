import type { Metadata } from 'next'

// What is being compared lives in the visitor's browser, so the page has
// nothing of its own to index.
export const metadata: Metadata = {
  title: 'Compare properties',
  description: 'Compare PropGroup properties side by side: price, size, bedrooms and location.',
  robots: { index: false, follow: true },
}

export default function CompareLayout({ children }: { children: React.ReactNode }) {
  return children
}
