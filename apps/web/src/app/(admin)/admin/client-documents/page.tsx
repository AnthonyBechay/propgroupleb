'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { BookOpenText, Copy, Plus, Trash2 } from 'lucide-react'
import { apiClient, type ClientDocumentRow } from '@/lib/api/client'
import { useAdminData } from '@/lib/api/use-admin-data'
import { ConfirmDialog } from '@/components/admin/ui/ConfirmDialog'
import { FilterSearch } from '@/components/admin/ui/form'
import { EmptyState, PageHeader } from '@/components/admin/ui/layout'
import { LoadState } from '@/components/admin/ui/LoadState'
import { toast } from '@/components/ui/use-toast'

const iconButton = 'flex w-12 shrink-0 items-center justify-center border-l border-slate-100 text-slate-500 transition-colors disabled:opacity-40'
const newButton = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800'

/** Every PDF put together for a client, last edited first. */
export default function ClientDocumentsPage() {
  const router = useRouter()
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [page, setPage] = useState(1)
  const [target, setTarget] = useState<ClientDocumentRow | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => { setTerm(search.trim()); setPage(1) }, 300)
    return () => clearTimeout(t)
  }, [search])

  const { data, error, loading, reload } = useAdminData(
    () => apiClient.listClientDocuments({ search: term, page, limit: 25 }),
    [term, page],
  )
  const rows = data?.data ?? []
  const pages = data?.pagination?.pages ?? 1

  async function run(action: () => Promise<void>, failed: string) {
    setBusy(true)
    try {
      await action()
    } catch (e) {
      toast({ title: failed, description: e instanceof Error ? e.message : undefined, variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  const duplicate = (row: ClientDocumentRow) => run(async () => {
    const copy = await apiClient.duplicateClientDocument(row.id)
    if (copy.data) router.push(`/admin/client-documents/${copy.data.id}`)
  }, 'Could not copy it')

  const remove = () => run(async () => {
    if (!target) return
    await apiClient.deleteClientDocument(target.id)
    setTarget(null)
    if (rows.length === 1 && page > 1) setPage(page - 1)
    else reload()
  }, 'Could not delete it')

  return (
    <div className="mx-auto max-w-4xl py-2 sm:py-4">
      <PageHeader
        title="Client documents"
        description="A PDF for one client: pick properties from any market, adjust the text, prices and photos, and send it."
        actions={<Link href="/admin/client-documents/new" className={`${newButton} w-full sm:w-auto`}><Plus className="h-4 w-4" /> New document</Link>}
      />
      <FilterSearch value={search} onChange={setSearch} placeholder="Search client or title" />

      {loading && !data ? (
        <LoadState />
      ) : error ? (
        <LoadState error={error} onRetry={reload} />
      ) : rows.length === 0 ? (
        <EmptyState
          className="mt-4"
          icon={<BookOpenText className="h-10 w-10" />}
          title={term ? 'No document matches.' : 'No documents yet.'}
          description={term ? 'Try another name.' : 'Choose a client, add the properties they should see, and check every page before it goes out.'}
        />
      ) : (
        <ul className="mt-4 divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {rows.map((r) => (
            <li key={r.id} className="flex items-stretch">
              <Link href={`/admin/client-documents/${r.id}`} className="min-w-0 flex-1 px-4 py-3 hover:bg-slate-50">
                <p className="truncate text-sm font-medium text-slate-900">{r.clientName || 'No client yet'}</p>
                <p className="truncate text-sm text-slate-600">{r.title}</p>
                <p className="mt-0.5 truncate text-xs text-slate-500">
                  {[
                    r.projectTitles.length > 2 ? `${r.projectTitles.length} properties` : r.projectTitles.join(', ') || 'No properties yet',
                    new Date(r.updatedAt).toLocaleDateString([], { dateStyle: 'medium' }),
                    r.createdByName,
                  ].filter(Boolean).join(' · ')}
                </p>
              </Link>
              <button type="button" disabled={busy} onClick={() => duplicate(r)} aria-label={`Copy ${r.title} for another client`} title="Copy for another client" className={`${iconButton} hover:bg-slate-50 hover:text-slate-900`}>
                <Copy className="h-4 w-4" />
              </button>
              <button type="button" disabled={busy} onClick={() => setTarget(r)} aria-label={`Delete ${r.title}`} title="Delete" className={`${iconButton} hover:bg-red-50 hover:text-red-600`}>
                <Trash2 className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {pages > 1 && (
        <div className="mt-4 flex items-center justify-center gap-3 text-sm">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="min-h-11 rounded-lg border border-slate-300 px-4 disabled:opacity-40">Previous</button>
          <span className="text-slate-500">{page} / {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)} className="min-h-11 rounded-lg border border-slate-300 px-4 disabled:opacity-40">Next</button>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(target)}
        tone="danger"
        busy={busy}
        title={`Delete “${target?.title ?? ''}”?`}
        description={`${target?.clientName ? `Made for ${target.clientName}. ` : ''}The PDFs already sent are not affected, but this document can no longer be opened or edited.`}
        confirmLabel="Delete document"
        onConfirm={remove}
        onClose={() => setTarget(null)}
      />
    </div>
  )
}
