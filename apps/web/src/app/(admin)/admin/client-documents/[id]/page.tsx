'use client'

import { useState } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { DocumentBuilder } from '@/components/client-document/DocumentBuilder'
import { LoadState } from '@/components/admin/ui/LoadState'
import { useAuth } from '@/contexts/AuthContext'
import { apiClient } from '@/lib/api/client'
import { adminGet, useAdminData } from '@/lib/api/use-admin-data'
import { fetchProjects } from '@/lib/client-document/catalogue'
import { workingEmail } from '@/lib/client-document/brand'
import { emptyDraft, type DocContent, type DocDraft } from '@/lib/client-document/model'

/** Over the defaults, so a document saved before a setting existed still opens. */
function contentOf(saved: DocContent): DocContent {
  const { content } = emptyDraft()
  return {
    ...content,
    ...saved,
    options: { ...content.options, ...saved.options },
    preparedBy: { ...saved.preparedBy, email: workingEmail(saved.preparedBy.email) },
  }
}

/**
 * `new` starts one, filled in from ?leadId= (a client's card), ?buildingId= (a
 * property's page) or ?copyOf= (another document, for someone else). Anything else opens a saved document.
 */
export default function ClientDocumentPage() {
  const pathname = usePathname()
  const query = useSearchParams()
  const { user } = useAuth()
  // Fixed for the life of the page: saving a new document puts its id in the
  // address bar, and that must not load it again over what is being typed.
  // Read from the address, not the route params: going Back to a document that
  // began as `new` restores the params it began with, and a blank page there
  // would be saved as a second document.
  const [id] = useState(() => {
    const last = decodeURIComponent(pathname.split('/').pop() ?? 'new')
    return last === 'new' ? null : last
  })

  const { data, error, loading, reload } = useAdminData<DocDraft>(async () => {
    if (id) {
      const { data: row } = await apiClient.getClientDocument(id)
      if (!row) throw new Error('Not found')
      return {
        title: row.title,
        clientName: row.clientName ?? '',
        leadId: row.leadId,
        content: contentOf(row.content),
      }
    }
    const draft = emptyDraft()
    draft.content.preparedBy = {
      name: [user?.firstName, user?.lastName].filter(Boolean).join(' '),
      // Empty prints the office's own, which follows the market.
      phone: user?.phone || '',
      email: '',
    }
    const leadId = query.get('leadId')
    const buildingId = query.get('buildingId')
    const copyOf = query.get('copyOf')
    const [lead, added, source] = await Promise.all([
      leadId ? adminGet<{ id: string; name: string }>(`/api/crm/${leadId}`) : null,
      buildingId ? fetchProjects([buildingId]) : null,
      copyOf ? apiClient.getClientDocument(copyOf) : null,
    ])
    if (lead?.id) { draft.leadId = lead.id; draft.clientName = lead.name }
    if (added?.failed) throw new Error('Could not load that property')
    if (source?.data) {
      draft.title = source.data.title
      // The greeting names the first client, so it does not travel.
      draft.content = { ...contentOf(source.data.content), intro: '', preparedBy: draft.content.preparedBy }
    }
    draft.content.projects.push(...(added?.projects ?? []))
    return draft
  }, [id])

  if (loading || error || !data) return <LoadState error={error} onRetry={reload} label="Opening the document…" />
  return <DocumentBuilder id={id} initial={data} />
}
