'use client'

import { useState } from 'react'
import { useParams, useSearchParams } from 'next/navigation'
import { DocumentBuilder } from '@/components/client-document/DocumentBuilder'
import { LoadState } from '@/components/admin/ui/LoadState'
import { DEFAULT_BRANDING } from '@/components/proposal/ProposalDocument'
import { useAuth } from '@/contexts/AuthContext'
import { apiClient } from '@/lib/api/client'
import { adminGet, useAdminData } from '@/lib/api/use-admin-data'
import { fetchProjects } from '@/lib/client-document/catalogue'
import { emptyDraft, type DocDraft } from '@/lib/client-document/model'

/**
 * `new` starts one, filled in from ?leadId= (a client's card) and ?buildingId=
 * (a property's page). Anything else opens a saved document.
 */
export default function ClientDocumentPage() {
  const params = useParams<{ id: string }>()
  const query = useSearchParams()
  const { user } = useAuth()
  // Fixed for the life of the page: saving a new document puts its id in the
  // address bar, and that must not load it again over what is being typed.
  const [id] = useState(params.id === 'new' ? null : params.id)

  const { data, error, loading, reload } = useAdminData<DocDraft>(async () => {
    if (id) {
      const { data: row } = await apiClient.getClientDocument(id)
      if (!row) throw new Error('Not found')
      const blank = emptyDraft()
      return {
        title: row.title,
        clientName: row.clientName ?? '',
        leadId: row.leadId,
        // Over the defaults, so a document saved before a setting existed still opens.
        content: { ...blank.content, ...row.content, options: { ...blank.content.options, ...row.content.options } },
      }
    }
    const draft = emptyDraft()
    draft.content.preparedBy = {
      name: [user?.firstName, user?.lastName].filter(Boolean).join(' '),
      phone: user?.phone || DEFAULT_BRANDING.phone,
      email: DEFAULT_BRANDING.email,
    }
    const leadId = query.get('leadId')
    const buildingId = query.get('buildingId')
    const [lead, added] = await Promise.all([
      leadId ? adminGet<{ id: string; name: string }>(`/api/crm/${leadId}`) : null,
      buildingId ? fetchProjects([buildingId]) : null,
    ])
    if (lead?.id) { draft.leadId = lead.id; draft.clientName = lead.name }
    if (added?.failed) throw new Error('Could not load that property')
    draft.content.projects = added?.projects ?? []
    return draft
  }, [id])

  if (loading || error || !data) return <LoadState error={error} onRetry={reload} label="Opening the document…" />
  return <DocumentBuilder id={id} initial={data} />
}
