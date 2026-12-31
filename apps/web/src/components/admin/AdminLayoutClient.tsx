'use client'

import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useAuth } from '@/contexts/AuthContext'
import { Sidebar } from '@/components/admin/Sidebar'
import { AdminHeader } from '@/components/admin/AdminHeader'
import { Loader2 } from 'lucide-react'
import { canAccessAdmin, canAccessAdminPath, adminHomeFor } from '@/lib/permissions'

export function AdminLayoutClient({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const { user, loading } = useAuth()
  // Lives here rather than in the header so the drawer and the desktop sidebar
  // can be the same component rendered twice.
  const [navOpen, setNavOpen] = useState(false)

  // A tap on a nav link navigates; the drawer must not stay over the page.
  useEffect(() => { setNavOpen(false) }, [pathname])

  // While the drawer is over the page, the page behind it must not scroll —
  // otherwise a swipe on the overlay scrolls the content you can't see.
  useEffect(() => {
    if (!navOpen) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [navOpen])

  useEffect(() => {
    if (loading) return

    if (!user) {
      router.push(`/auth/login?next=${encodeURIComponent(pathname || '/admin')}`)
      return
    }
    if (!user.isActive || user.bannedAt) {
      router.push('/auth/banned')
      return
    }
    if (!canAccessAdmin(user.role)) {
      router.push('/unauthorized')
      return
    }
    // A CRM_MANAGER belongs in the back office, but only in the CRM. Send them
    // to the one place they can work rather than to /unauthorized, which reads
    // as "you don't belong here" for a role that does.
    if (!canAccessAdminPath(user.role, pathname)) {
      router.replace(adminHomeFor(user.role))
    }
  }, [user, loading, router, pathname])

  const allowed = !!user && user.isActive && !user.bannedAt && canAccessAdminPath(user.role, pathname)

  if (loading || !allowed) {
    // The same picture as the iPhone app's launch image (public/splash, made
    // from this icon at 42% of the screen's width, centred on white), so a
    // cold start reads as one logo screen and then the page. It also gives
    // WebKit something to paint: with only a line of text it waits for every
    // script before drawing anything, and the app sat on a blank white screen.
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-white">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icon-512x512.png" alt="PropGroup" width={512} height={512} className="w-[42vw] max-w-[220px] h-auto" />
        {!loading && (
          <p className="absolute bottom-[20%] inset-x-0 flex items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Redirecting…
          </p>
        )}
      </div>
    )
  }

  // Full-screen pages: the city maps are shown to clients across a desk, so
  // they take the whole window and carry their own way back to the menu.
  if (pathname?.startsWith('/admin/city-maps/')) {
    return <div className="fixed inset-0 bg-slate-100">{children}</div>
  }

  return (
    <div className="min-h-screen bg-slate-200/70">
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
      <div className="lg:pl-64">
        <AdminHeader onOpenNav={() => setNavOpen(true)} />
        <main className="py-3 sm:py-4">
          {/* `min-w-0` stops a wide table or the CRM board from forcing the
              whole shell wider than the viewport on a phone. */}
          <div className="mx-auto min-w-0 max-w-[1600px] px-4 sm:px-5 lg:px-8">
            {children}
          </div>
        </main>
      </div>
    </div>
  )
}
