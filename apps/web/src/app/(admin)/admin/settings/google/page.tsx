'use client'

import { useEffect, useState } from 'react'
import { Calendar, CheckCircle2, Contact, Loader2 } from 'lucide-react'
import { PageHeader } from '@/components/admin/ui/layout'
import { LoadState } from '@/components/admin/ui/LoadState'
import { API_URL, adminGet, useAdminData } from '@/lib/api/use-admin-data'

interface SyncResult { at: string; ok: boolean; summary: string }
interface Status {
  configured: boolean
  redirectUri: string
  connected: boolean
  email: string | null
  connectedAt: string | null
  error: string | null
  contacts: { linked: number; last: SyncResult | null }
  calendar: { last: SyncResult | null }
}

/**
 * The company's Google account: clients become its contacts, bookings become
 * its calendar events. Connected once, by an admin.
 */
export default function GoogleSettingsPage() {
  const { data, error, loading, reload } = useAdminData<Status>(() => adminGet<Status>('/api/google/status'), [])
  const [busy, setBusy] = useState<'connect' | 'sync' | 'disconnect' | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  // Google sends the browser back here with how it went.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('connected')) setMessage({ ok: true, text: 'Connected. The first sync has started; it can take a few minutes.' })
    else if (q.get('error')) setMessage({ ok: false, text: q.get('error')! })
    if (q.size) window.history.replaceState(null, '', window.location.pathname)
  }, [])

  const post = async (path: string, method = 'POST') => {
    const res = await fetch(`${API_URL}/api/google${path}`, { method, credentials: 'include' }).catch(() => null)
    const body = await res?.json().catch(() => null)
    if (!res?.ok) throw new Error(body?.message || 'That did not work. Try again.')
    return body?.data
  }
  const run = async (what: NonNullable<typeof busy>, fn: () => Promise<void>) => {
    setBusy(what)
    setMessage(null)
    try { await fn() } catch (e) { setMessage({ ok: false, text: (e as Error).message }) } finally { setBusy(null) }
  }
  const connect = () => run('connect', async () => { window.location.href = (await post('/connect')).url })
  const sync = () => run('sync', async () => { await post('/sync'); await reload() })
  const disconnect = () => {
    if (!window.confirm('Disconnect the Google account?\n\nNothing more is sent. Contacts and events already in Google stay there.')) return
    void run('disconnect', async () => { await post('', 'DELETE'); await reload() })
  }

  const primary = 'inline-flex min-h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50'
  const secondary = 'inline-flex min-h-11 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'

  return (
    <div className="max-w-3xl space-y-5">
      <PageHeader
        className="mb-0"
        title="Google account"
        description="One company account. Every client becomes a contact on phones signed in to it, and calls, viewings and meetings appear in its calendar."
        backHref="/admin/settings"
        backLabel="Back to settings"
        crumbs={[{ label: 'Settings', href: '/admin/settings' }, { label: 'Google account' }]}
      />
      {message && (
        <p role="status" className={`rounded-xl border px-4 py-3 text-sm ${message.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-800'}`}>{message.text}</p>
      )}

      {!data ? <LoadState error={loading ? null : error} onRetry={reload} /> : (
        <>
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            {data.connected ? (
              <>
                <p className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  {!data.error && <CheckCircle2 className="h-5 w-5 text-emerald-600" />} {data.email}
                </p>
                {data.error && <p className="mt-2 text-sm text-red-700">{data.error}</p>}
                <div className="mt-4 flex flex-wrap gap-2">
                  {data.error
                    ? <button type="button" onClick={connect} disabled={Boolean(busy)} className={primary}>Connect again</button>
                    : <button type="button" onClick={sync} disabled={Boolean(busy)} className={primary}>{busy === 'sync' && <Loader2 className="h-4 w-4 animate-spin" />} Sync now</button>}
                  <button type="button" onClick={disconnect} disabled={Boolean(busy)} className={secondary}>Disconnect</button>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold text-slate-900">Not connected</p>
                <p className="mt-1 text-sm text-slate-600">Sign in with the company&apos;s Google account and allow Contacts and Calendar.</p>
                <button type="button" onClick={connect} disabled={Boolean(busy) || !data.configured} className={`${primary} mt-4`}>
                  {busy === 'connect' && <Loader2 className="h-4 w-4 animate-spin" />} Connect Google account
                </button>
                {!data.configured && <p className="mt-2 text-sm text-red-700">The server is missing GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET or BACKEND_URL.</p>}
              </>
            )}
          </section>

          {data.connected && (
            <div className="grid gap-3 sm:grid-cols-2">
              <SyncCard icon={Contact} title="Contacts" every="Every 15 minutes" last={data.contacts.last} extra={`${data.contacts.linked} ${data.contacts.linked === 1 ? 'client' : 'clients'} in Google Contacts`}
                text="New clients are added under the label “PropGroup clients”. Change a name, email, number or note on the contact and the client card follows; if both changed, the CRM wins. Contacts you already had keep their name, and nothing is deleted." />
              <SyncCard icon={Calendar} title="Calendar" every="On every booking, and every 5 minutes" last={data.calendar.last}
                text="Move or delete one of these events in Google Calendar and the booking follows. Other events on the calendar block that time for calls." />
            </div>
          )}

          <details className="rounded-2xl border border-slate-200 bg-white p-5" open={!data.connected}>
            <summary className="cursor-pointer text-sm font-semibold text-slate-900">Setting it up in Google Cloud, once</summary>
            <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-slate-700">
              <li>Open the Google Cloud project that already runs “Sign in with Google”.</li>
              <li>In APIs and services, turn on <strong>Google People API</strong> and <strong>Google Calendar API</strong>.</li>
              <li>In Credentials, open the web client and add this authorised redirect URI:
                <code className="mt-1 block select-all break-all rounded-lg bg-slate-100 px-3 py-2 text-xs">{data.redirectUri}</code>
              </li>
              <li>In the consent screen, check the app is <strong>In production</strong>. While it says Testing, Google ends the connection after 7 days.</li>
              <li>Press Connect above. If Google says it has not verified the app, choose Advanced, then continue.</li>
            </ol>
          </details>
        </>
      )}
    </div>
  )
}

function SyncCard({ icon: Icon, title, every, text, extra, last }: {
  icon: React.ComponentType<{ className?: string }>; title: string; every: string; text: string; extra?: string; last: SyncResult | null
}) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><Icon className="h-4 w-4 text-slate-500" /> {title}</h2>
      {extra && <p className="mt-2 text-sm text-slate-900">{extra}</p>}
      <p className={`mt-1 text-sm ${last && !last.ok ? 'text-red-700' : 'text-slate-600'}`}>
        {last ? <>{last.ok ? last.summary : `Last sync failed: ${last.summary}`} <span className="text-slate-400">({new Date(last.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })})</span></> : 'Not synced yet'}
      </p>
      <p className="mt-2 text-sm text-slate-500">{text}</p>
      <p className="mt-2 text-xs text-slate-400">{every}</p>
    </section>
  )
}
