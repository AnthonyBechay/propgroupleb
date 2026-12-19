'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { BookOpenText, Plus } from 'lucide-react'
import { apiClient, type ClientDocumentRow } from '@/lib/api/client'

/** The personalised PDFs made for this client, on their card. */
export function ClientDocuments({ leadId }: { leadId: string }) {
  const [rows, setRows] = useState<ClientDocumentRow[] | null>(null)

  useEffect(() => {
    let live = true
    apiClient.listClientDocuments({ leadId, limit: 20 })
      .then((r) => live && setRows(r.data ?? []))
      .catch(() => live && setRows([]))
    return () => { live = false }
  }, [leadId])

  return (
    <section className="bg-white border border-slate-200 rounded-xl p-4">
      <div className="mb-3 flex items-center gap-1.5">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide flex items-center gap-1.5">
          <BookOpenText className="h-3.5 w-3.5" /> Documents
          {rows && rows.length > 0 && <span className="font-normal normal-case">({rows.length})</span>}
        </p>
        <Link
          href={`/admin/client-documents/new?leadId=${leadId}`}
          className="ml-auto inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
        >
          <Plus className="h-3.5 w-3.5" /> New
        </Link>
      </div>
      {rows === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-500">None made yet.</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r) => (
            <li key={r.id}>
              <Link href={`/admin/client-documents/${r.id}`} className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-2 hover:bg-slate-50">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-slate-800">{r.title}</span>
                  <span className="block truncate text-xs text-slate-500">{r.projectTitles.join(', ') || 'No properties yet'}</span>
                </span>
                <span className="shrink-0 text-xs text-slate-500">{new Date(r.updatedAt).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
