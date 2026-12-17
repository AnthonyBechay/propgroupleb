import type { LatLng, PointKind, Verdict, ZoneType } from '@/lib/city-maps'
import { API_URL } from '@/lib/api/use-admin-data'

/**
 * The team's changes to a city map: verdicts, types, colours, hidden areas,
 * reshaped outlines, and how the map is drawn.
 *
 * Saved in the database (`/api/city-maps/:slug`, one shared record per city),
 * so the map opens the same the next day and on any device. This browser keeps
 * a copy too, for a first paint before the API answers and for when it can't.
 * The city's data file (`lib/city-maps/<city>.ts`) is never changed by this.
 */

export type LayerKey = PointKind | 'projects'
export type BaseMap = 'light' | 'streets' | 'satellite' | 'dark'
export type ColourBy = 'verdict' | 'type' | 'plain'

export interface RegionOverride {
  hidden?: boolean
  colour?: string
  verdict?: Verdict
  type?: ZoneType
  outline?: LatLng[]
}

export interface MapSettings {
  base: BaseMap
  colourBy: ColourBy
  /** Fill opacity of the regions, 0.05–0.85. */
  opacity: number
  borders: boolean
  labels: boolean
  labelSize: number
  /** When a region is picked, fade the others right down. */
  spotlight: boolean
  /** Hides back-office details (admin links, missing-pin warnings, notes on the data). */
  clientMode: boolean
  layers: Record<LayerKey, boolean>
  rings: { on: boolean; centre: LatLng | null; km: number[] }
  tourSeconds: number
  regions: Record<string, RegionOverride>
}

export const LAYERS: LayerKey[] = ['projects', 'airport', 'transport', 'landmark', 'opportunity', 'risk']

export const DEFAULT_SETTINGS: MapSettings = {
  base: 'light',
  colourBy: 'verdict',
  opacity: 0.4,
  borders: true,
  labels: true,
  labelSize: 12,
  spotlight: true,
  clientMode: false,
  layers: { projects: true, airport: true, transport: true, landmark: false, opportunity: true, risk: true },
  rings: { on: false, centre: null, km: [1, 2, 3, 5] },
  tourSeconds: 8,
  regions: {},
}

export interface BaseMapSpec {
  label: string
  url: string
  /** Street and place names drawn on top, for backgrounds that ship them apart. */
  labelsUrl?: string
  attribution: string
  /** Deepest zoom the server has tiles for; deeper zooms enlarge those. */
  nativeZoom: number
}

/**
 * Every background here works with no API key. (CARTO's light/dark tiles were
 * used first and now answer "API key required" on every tile.)
 */
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services'
export const BASE_MAPS: Record<BaseMap, BaseMapSpec> = {
  light: {
    label: 'Light',
    url: `${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    labelsUrl: `${ESRI}/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
    attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    nativeZoom: 16,
  },
  streets: {
    label: 'Streets',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>',
    nativeZoom: 19,
  },
  satellite: {
    label: 'Satellite',
    url: `${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
    attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
    nativeZoom: 19,
  },
  dark: {
    label: 'Dark',
    url: `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    labelsUrl: `${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
    attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    nativeZoom: 16,
  },
}

const key = (slug: string) => `pg-city-map:${slug}:v1`

/** Merge field by field, so a setting added later gets its default. */
export function withDefaults(saved: Partial<MapSettings>): MapSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    layers: { ...DEFAULT_SETTINGS.layers, ...(saved.layers ?? {}) },
    rings: { ...DEFAULT_SETTINGS.rings, ...(saved.rings ?? {}) },
    regions: saved.regions ?? {},
  }
}

/** This browser's copy, or null if it has none. */
export function loadLocal(slug: string): MapSettings | null {
  try {
    const raw = window.localStorage.getItem(key(slug))
    return raw ? withDefaults(JSON.parse(raw) as Partial<MapSettings>) : null
  } catch {
    return null
  }
}

export function saveLocal(slug: string, s: MapSettings) {
  try { window.localStorage.setItem(key(slug), JSON.stringify(s)) } catch { /* private mode: keep it in memory */ }
}

/** The saved map, or null when nobody has changed this city yet. Throws if the API can't be reached. */
export async function loadSaved(slug: string): Promise<MapSettings | null> {
  const res = await fetch(`${API_URL}/api/city-maps/${encodeURIComponent(slug)}`, { credentials: 'include', cache: 'no-store' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  const saved = body.data?.settings as Partial<MapSettings> | undefined
  return saved ? withDefaults(saved) : null
}

/** `keepalive` lets a save started as the tab closes still reach the API. */
export async function storeSaved(slug: string, s: MapSettings, keepalive = false): Promise<void> {
  const res = await fetch(`${API_URL}/api/city-maps/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    credentials: 'include',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: s }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}
