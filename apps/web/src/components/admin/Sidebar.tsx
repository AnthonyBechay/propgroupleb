'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { usePathname } from 'next/navigation'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import {
  Home,
  Building2,
  Users,
  FileText,
  Settings,
  BarChart3,
  LogOut,
  MessageSquare,
  ExternalLink,
  Inbox,
  MapPin,
  ListFilter,
  ClipboardList,
  X, Layers, Sun, MessageCircle, Bot, Bell, Gauge, Wallet, Handshake, Percent, Megaphone, Map as MapIcon, FileSignature, ListOrdered, ListChecks, CalendarDays, Briefcase, BookOpenText,
} from 'lucide-react'
import { CITY_MAPS } from '@/lib/city-maps'
import { useAuth } from '@/contexts/AuthContext'
import { canAccessAdminPath, isSuperAdmin, ROLE_LABELS, type Role } from '@/lib/permissions'
import { cn } from '@/lib/utils'

interface NavItem {
  name: string
  href: string
  icon: React.ComponentType<{ className?: string }>
  /** Matched in addition to `href` so a detail route keeps its parent lit. */
  match?: string[]
  /** Which count to badge it with — something arrived and nobody has looked. */
  badge?: BadgeKey
  /** Sub-routes that are their own menu entry, so this one stays unlit there. */
  except?: string[]
}

type BadgeKey = 'inbox' | 'sort' | 'inquiries' | 'contacts' | 'submissions'

interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

/**
 * Sections, not accordions.
 *
 * These used to be collapsible: each group remembered its open state in
 * localStorage, and the group containing the current route force-opened itself
 * on every navigation. So the nav re-laid itself out as you used it — going to
 * Settings expanded System and pushed nothing, but coming back to Properties
 * expanded Inventory and shoved System five rows down. Every link was at a
 * different height on every page, which is the "sliding menu": you learn where
 * Listings is, and next time it isn't there.
 *
 * Collapsing was solving a problem this list doesn't have. Eleven links fit.
 * They are now always visible, always in the same place, and the headers are
 * plain labels with nothing to click.
 */
const GROUPS: NavGroup[] = [
  {
    // First, because it is where the day's work arrives — every way a client
    // or an owner reaches us, each badged when something new is waiting.
    id: 'clients',
    label: 'Clients',
    items: [
      // Sort first: it is where a day's backlog gets cleared, one person at a
      // time. The badge is how many people are waiting on a decision.
      { name: 'Sort', href: '/admin/crm/sort', icon: Layers, badge: 'sort' },
      // …and this is where they go once sorted: to send, checking, talking, planned.
      { name: 'Following up', href: '/admin/crm/following', icon: ListChecks },
      { name: 'Today', href: '/admin/crm/today', icon: Sun },
      { name: 'Calendar', href: '/admin/crm/calendar', icon: CalendarDays },
      // One client and one property, from the first viewing until it closes.
      { name: 'Deals', href: '/admin/crm', icon: Briefcase, except: ['/admin/crm/sort', '/admin/crm/following', '/admin/crm/today', '/admin/crm/calendar'] },
      { name: 'WhatsApp', href: '/admin/inbox', icon: MessageCircle, badge: 'inbox' },
      { name: 'Clients', href: '/admin/clients', icon: Users },
      // A PDF for one client: any properties, edited before it goes out.
      { name: 'Client documents', href: '/admin/client-documents', icon: BookOpenText },
      { name: 'Viewing agreements', href: '/admin/agreements', icon: FileSignature },
      { name: 'Inquiries', href: '/admin/inquiries', icon: MessageSquare, badge: 'inquiries' },
      { name: 'Contact messages', href: '/admin/contacts', icon: Inbox, badge: 'contacts' },
      { name: 'Owner submissions', href: '/admin/submissions', icon: ClipboardList, badge: 'submissions' },
    ],
  },
  {
    id: 'inventory',
    label: 'Inventory',
    items: [
      // Listings are reached from each property (its units' "listings" links)
      // and keep Properties lit; a second list of the same stock was one more
      // place to look.
      { name: 'Properties', href: '/admin/buildings', icon: Building2, match: ['/admin/listings'] },
      { name: 'Storefront order', href: '/admin/storefront-order', icon: ListOrdered },
      { name: 'Location guides', href: '/admin/location-guides', icon: MapPin },
      // One entry per city in lib/city-maps — a new city adds itself here.
      ...CITY_MAPS.map((c) => ({ name: `Understand ${c.city}`, href: `/admin/city-maps/${c.slug}`, icon: MapIcon })),
      { name: 'Documents', href: '/admin/documents', icon: FileText },
    ],
  },
  {
    // Admin only: CRM_MANAGER never sees commission, and canAccessAdminPath
    // keeps these off their rail.
    id: 'money',
    label: 'Money',
    items: [
      { name: 'Accounting', href: '/admin/accounting', icon: Wallet },
      { name: 'Brokers', href: '/admin/brokers', icon: Handshake },
    ],
  },
  {
    id: 'system',
    label: 'Insights and setup',
    items: [
      { name: 'Analytics', href: '/admin/analytics', icon: BarChart3 },
      // Users, site content and the old chat-assistant address are reached
      // from the Settings cards, and keep Settings lit while open.
      { name: 'Settings', href: '/admin/settings', icon: Settings, match: ['/admin/users', '/admin/content', '/admin/ai-settings'] },
    ],
  },
]

/** Every nav destination, flattened — the header's breadcrumb reads this too. */
export const ADMIN_NAV_ITEMS = [
  { name: 'Dashboard', href: '/admin', icon: Home },
  ...GROUPS.flatMap((g) => g.items),
  // Not in the rail any more, but still a place you can search for.
  { name: 'Listings', href: '/admin/listings', icon: ListFilter },
  { name: 'Meta ads', href: '/admin/settings/ads', icon: Megaphone },
  { name: 'Users and roles', href: '/admin/users', icon: Users },
  { name: 'Chat assistant', href: '/admin/settings/assistant', icon: Bot },
  { name: 'Notifications', href: '/admin/settings/notifications', icon: Bell },
  { name: 'AI usage and budget', href: '/admin/settings/ai-usage', icon: Gauge },
  { name: 'Commission', href: '/admin/settings/commission', icon: Percent },
  { name: 'Markets', href: '/admin/settings/markets', icon: MapPin },
  { name: 'Google account', href: '/admin/settings/google', icon: CalendarDays },
  { name: 'Website content', href: '/admin/content', icon: FileText },
]

/**
 * The back-office nav — one component, two presentations.
 *
 * Desktop gets a fixed rail; below `lg` the same markup slides in as a drawer.
 * They used to be two separate lists in two files with two colour schemes and
 * two sets of links, which is why the mobile one still offered a page the
 * desktop one had dropped.
 */
export function Sidebar({ open = false, onClose }: { open?: boolean; onClose?: () => void }) {
  return (
    <>
      {/* Desktop rail */}
      <div className="hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex lg:w-64 lg:flex-col">
        <SidebarNav />
      </div>

      {/* Mobile drawer */}
      <div
        className={cn(
          'fixed inset-0 z-50 transition-opacity duration-200 lg:hidden',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        aria-hidden={!open}
      >
        <div className="absolute inset-0 bg-black/50" onClick={onClose} />
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Admin navigation"
          className={cn(
            'absolute inset-y-0 left-0 w-[17rem] max-w-[85vw] transition-transform duration-200 ease-out',
            open ? 'translate-x-0' : '-translate-x-full',
          )}
        >
          <SidebarNav onNavigate={onClose} onClose={onClose} />
        </div>
      </div>
    </>
  )
}

function isActive(pathname: string, item: NavItem): boolean {
  if (item.except?.some((h) => pathname === h || pathname.startsWith(h + '/'))) return false
  const all = [item.href, ...(item.match ?? [])]
  return all.some((h) => pathname === h || pathname.startsWith(h + '/'))
}

/**
 * The menu's badges. Polled once a minute and on every page change, so
 * opening Inquiries and reading them clears its badge on the way back.
 * Each count is asked only of a role that can open the page.
 */
function useNavCounts(role: Role, pathname: string): Partial<Record<BadgeKey, number>> {
  const [counts, setCounts] = useState<Partial<Record<BadgeKey, number>>>({})
  const canInbox = canAccessAdminPath(role, '/admin/inbox')
  const canSort = canAccessAdminPath(role, '/admin/crm/sort')
  const canRest = canAccessAdminPath(role, '/admin/inquiries')
  useEffect(() => {
    const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
    let alive = true
    const get = (path: string) =>
      fetch(`${apiUrl}${path}`, { credentials: 'include', cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => j?.data ?? null)
        .catch(() => null)
    const check = async () => {
      if (document.visibilityState === 'hidden') return
      const [inbox, sort, rest] = await Promise.all([
        canInbox ? get('/api/crm/inbox/unread/count') : null,
        canSort ? get('/api/crm/pipeline/sort/count') : null,
        canRest ? get('/api/admin/nav-counts') : null,
      ])
      if (!alive) return
      setCounts({
        ...(inbox ? { inbox: inbox.count ?? 0 } : {}),
        ...(sort ? { sort: sort.count ?? 0 } : {}),
        ...(rest ? { inquiries: rest.inquiries ?? 0, contacts: rest.contacts ?? 0, submissions: rest.submissions ?? 0 } : {}),
      })
    }
    void check()
    const timer = setInterval(check, 60_000)
    return () => { alive = false; clearInterval(timer) }
  }, [canInbox, canSort, canRest, pathname])
  return counts
}

function SidebarNav({ onNavigate, onClose }: { onNavigate?: () => void; onClose?: () => void }) {
  const pathname = usePathname()
  const { signOut, user } = useAuth()
  const role = (user?.role ?? 'USER') as Role
  const counts = useNavCounts(role, pathname)

  // A restricted role sees only what it can actually open. Filtering here (not
  // just guarding the route) is the difference between a nav that reflects the
  // job and one that offers five links ending in "Forbidden".
  const groups = GROUPS
    .map((g) => ({ ...g, items: g.items.filter((i) => canAccessAdminPath(role, i.href)) }))
    .filter((g) => g.items.length > 0)

  const showDashboard = canAccessAdminPath(role, '/admin')
  const dashboardActive = pathname === '/admin'

  // `min-h-11` keeps every row at the ~44px Apple/Android minimum touch target;
  // at the old `p-2.5` these were 36px and consistently mis-tapped on a phone.
  const linkCls = (active: boolean) =>
    cn(
      'group relative flex min-h-11 items-center gap-x-3 rounded-lg px-2.5 py-2.5 text-sm font-medium leading-6 transition-colors',
      active ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-white',
    )
  const iconCls = (active: boolean) =>
    cn('h-5 w-5 shrink-0', active ? 'text-white' : 'text-zinc-500 group-hover:text-zinc-300')

  return (
    <div className="flex h-full grow flex-col gap-y-4 overflow-y-auto overscroll-contain border-r border-zinc-800 bg-zinc-900 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5">
      {/* Brand */}
      <div className="flex h-16 shrink-0 items-center gap-3">
        <Image src="/logo.png" alt="PropGroup" width={36} height={36} className="brightness-0 invert" />
        <div className="min-w-0 flex-1">
          <span className="block text-base font-bold leading-tight text-white">Back office</span>
          <span
            className={cn(
              'mt-0.5 inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-semibold text-white',
              isSuperAdmin(role) ? 'bg-amber-600' : role === 'ADMIN' ? 'bg-zinc-700' : 'bg-emerald-700',
            )}
          >
            {ROLE_LABELS[role] ?? role}
          </span>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close navigation"
            className="-mr-1 flex h-11 w-11 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      <nav className="flex flex-1 flex-col">
        <ul role="list" className="flex flex-1 flex-col gap-y-1">
          {showDashboard && (
            <li className="-mx-2">
              <Link href="/admin" onClick={onNavigate} className={linkCls(dashboardActive)}>
                <Home className={iconCls(dashboardActive)} aria-hidden="true" />
                Dashboard
                {dashboardActive && <ActiveMark />}
              </Link>
            </li>
          )}

          {groups.map((group) => (
            <li key={group.id} className="-mx-2 mt-4 first:mt-2">
              {/* A label, not a button. Nothing here opens or closes. */}
              <p className="px-2.5 pb-1 text-xs font-semibold uppercase tracking-wider text-zinc-600">
                {group.label}
              </p>
              <ul role="list" className="space-y-0.5">
                {group.items.map((item) => {
                  const active = isActive(pathname, item)
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        onClick={onNavigate}
                        aria-current={active ? 'page' : undefined}
                        className={linkCls(active)}
                      >
                        <item.icon className={iconCls(active)} aria-hidden="true" />
                        <span className="truncate">{item.name}</span>
                        {item.badge && (counts[item.badge] ?? 0) > 0 && (
                          <span
                            className={cn(
                              'ml-auto min-w-5 h-5 px-1.5 rounded-full text-xs font-semibold inline-flex items-center justify-center',
                              item.badge === 'inbox' ? 'bg-emerald-500 text-white' : 'bg-red-500 text-white',
                            )}
                            aria-label={`${counts[item.badge]} new`}
                          >
                            {(counts[item.badge] ?? 0) > 99 ? '99+' : counts[item.badge]}
                          </span>
                        )}
                        {active && <ActiveMark />}
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </li>
          ))}

          <li className="-mx-2 mt-auto space-y-1 pt-6">
            <Link
              href="/"
              target="_blank"
              onClick={onNavigate}
              className="group flex min-h-11 w-full items-center gap-x-3 rounded-lg px-2.5 py-2.5 text-sm font-medium leading-6 text-zinc-400 transition-colors hover:bg-zinc-800/60 hover:text-white"
            >
              <ExternalLink className="h-5 w-5 shrink-0 text-zinc-500 group-hover:text-zinc-300" aria-hidden="true" />
              View website
            </Link>
            <button
              onClick={signOut}
              className="group flex min-h-11 w-full items-center gap-x-3 rounded-lg px-2.5 py-2.5 text-sm font-medium leading-6 text-zinc-400 transition-colors hover:bg-red-900/30 hover:text-red-400"
            >
              <LogOut className="h-5 w-5 shrink-0 text-zinc-500 group-hover:text-red-400" aria-hidden="true" />
              Sign out
            </button>
          </li>
        </ul>
      </nav>
    </div>
  )
}

/** The bar down the left edge of the active row — findable at a glance. */
function ActiveMark() {
  return (
    <span
      className="absolute inset-y-1.5 -left-2 w-1 rounded-r bg-white"
      aria-hidden="true"
    />
  )
}
