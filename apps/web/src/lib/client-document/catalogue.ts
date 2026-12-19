import { API_URL } from '@/lib/api/use-admin-data'
import { projectFrom, type DocProject } from './model'

/** One property with its units, or null when it is no longer in the catalogue. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fetchBuilding(id: string): Promise<any | null> {
  const res = await fetch(`${API_URL}/api/buildings/${encodeURIComponent(id)}`, {
    credentials: 'include',
    cache: 'no-store',
    // Building a document is not a visitor viewing the property.
    headers: { 'X-Prefetch': '1' },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Could not load the property (HTTP ${res.status})`)
  return (await res.json()).data
}

/** Properties ready for a document, in the order asked for. */
export async function fetchProjects(ids: string[]): Promise<{ projects: DocProject[]; failed: number }> {
  const results = await Promise.allSettled(ids.map(fetchBuilding))
  const projects = results.flatMap(r => (r.status === 'fulfilled' && r.value ? [projectFrom(r.value)] : []))
  return { projects, failed: ids.length - projects.length }
}
