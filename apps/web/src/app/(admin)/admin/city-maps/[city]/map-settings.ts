import type { LatLng, PointKind, Verdict, ZoneType } from '@/lib/city-maps'

/**
 * How one person likes the city map to look, kept in this browser only.
 *
 * Nothing here changes the city's data file: a verdict changed or an outline
 * dragged for a client meeting is a what-if on this screen. An outline worth
 * keeping is copied out ("Copy edited outlines") and pasted into
 * `lib/city-maps/<city>.ts` by hand.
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

export function loadSettings(slug: string): MapSettings {
  try {
    const raw = window.localStorage.getItem(key(slug))
    if (!raw) return DEFAULT_SETTINGS
    const saved = JSON.parse(raw) as Partial<MapSettings>
    // Merge field by field, so a setting added later gets its default.
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      layers: { ...DEFAULT_SETTINGS.layers, ...(saved.layers ?? {}) },
      rings: { ...DEFAULT_SETTINGS.rings, ...(saved.rings ?? {}) },
      regions: saved.regions ?? {},
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function saveSettings(slug: string, s: MapSettings) {
  try { window.localStorage.setItem(key(slug), JSON.stringify(s)) } catch { /* private mode: keep it in memory */ }
}
