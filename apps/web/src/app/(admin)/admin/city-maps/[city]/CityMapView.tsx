'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import 'leaflet/dist/leaflet.css'
import type { Circle, LayerGroup, Map as LeafletMap, Marker, Point, Polygon } from 'leaflet'
import {
  AlertTriangle, ArrowLeft, Building2, Check, ChevronDown, ChevronLeft, Lightbulb, List, LocateFixed,
  Maximize2, Minimize2, Pause, Play, Ruler, Search, Settings2, SkipBack, SkipForward, X,
} from 'lucide-react'
import { adminGetAllBuildings } from '@/lib/api/use-admin-data'
import { cn } from '@/lib/utils'
import {
  CITY_MAPS, POINT_COLOUR, POINT_LABEL, VERDICT_COLOUR, VERDICT_LABEL, ZONE_COLOUR, ZONE_LABEL,
  coordsOf, projectsIn, regionOf,
  type CityMap, type CityRegion, type LatLng, type OurProject, type Verdict, type ZoneType,
} from '@/lib/city-maps'
import {
  BASE_MAPS, DEFAULT_SETTINGS, LAYERS, loadLocal, loadSaved, saveLocal, storeSaved,
  type LayerKey, type MapSettings, type RegionOverride,
} from './map-settings'
import { MapSettingsPanel, PLAIN_COLOUR, PROJECT_COLOUR, SHORT_VERDICT, layerColour } from './MapSettingsPanel'

const GLYPH: Record<LayerKey, string> = {
  airport: '✈', transport: '⇄', landmark: '★', opportunity: '＋', risk: '!', projects: 'PG',
}
const VERDICT_ORDER: Verdict[] = ['strong', 'selective', 'caution', 'avoid']

type Mode = 'browse' | 'measure' | 'centre'

/** Project pins closer than this on screen are drawn as one bubble… */
const CLUSTER_PX = 46
/** …until this zoom, where every project gets its own pin. */
const UNGROUP_AT = 17

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
const shortName = (r: CityRegion) => r.name.split(' — ')[0].split(' – ')[0]

function colourOf(r: CityRegion, s: MapSettings): string {
  const own = s.regions[r.id]?.colour
  if (own) return own
  if (s.colourBy === 'type') return ZONE_COLOUR[r.type]
  if (s.colourBy === 'plain') return PLAIN_COLOUR
  return VERDICT_COLOUR[r.verdict]
}

function pinHtml(kind: LayerKey): string {
  const wide = kind === 'projects'
  return `<span style="display:flex;align-items:center;justify-content:center;width:${wide ? 32 : 24}px;height:${wide ? 26 : 24}px;border-radius:13px;background:${layerColour(kind)};color:#fff;font:700 ${wide ? 11 : 13}px/1 system-ui,sans-serif;border:2px solid #fff;box-shadow:0 1px 5px rgba(15,23,42,.5)">${GLYPH[kind]}</span>`
}

function labelHtml(name: string, size: number, dark: boolean): string {
  const ink = dark ? '#f8fafc' : '#0f172a'
  const halo = dark ? '#0f172a' : '#fff'
  return `<span style="position:absolute;transform:translate(-50%,-50%);white-space:nowrap;font:650 ${size}px/1 system-ui,sans-serif;color:${ink};text-shadow:0 0 3px ${halo},0 0 3px ${halo},0 0 3px ${halo},0 0 4px ${halo};pointer-events:none">${esc(name)}</span>`
}

function bubbleHtml(n: number, size: number): string {
  return `<span style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:${size}px;height:${size}px;border-radius:50%;background:${PROJECT_COLOUR};color:#fff;border:3px solid #fff;box-shadow:0 0 0 5px rgba(194,65,12,.22),0 2px 8px rgba(15,23,42,.35);cursor:pointer"><b style="font:700 ${size > 40 ? 16 : 14}px/1 system-ui,sans-serif">${n}</b><span style="font:700 8px/1 system-ui,sans-serif;opacity:.85;margin-top:2px;letter-spacing:.04em">PG</span></span>`
}

/** Middle of an outline — where its name is written. */
function middle(outline: LatLng[]): LatLng {
  return [
    outline.reduce((s, p) => s + p[0], 0) / outline.length,
    outline.reduce((s, p) => s + p[1], 0) / outline.length,
  ]
}

function formatKm(m: number) {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`
}

interface Found { key: string; label: string; hint: string; colour: string; go: () => void }

export function CityMapView({ city }: { city: CityMap }) {
  const holder = useRef<HTMLDivElement>(null)
  const map = useRef<LeafletMap | null>(null)
  const leaflet = useRef<typeof import('leaflet') | null>(null)
  const tiles = useRef<LayerGroup | null>(null)
  const shapes = useRef(new Map<string, Polygon>())
  const labels = useRef(new Map<string, Marker>())
  const groups = useRef(new Map<LayerKey, LayerGroup>())
  const pins = useRef(new Map<string, Marker>())
  const overlay = useRef<{ rings: LayerGroup; measure: LayerGroup; handles: LayerGroup } | null>(null)
  const [ready, setReady] = useState(false)

  // ── Settings: saved in the database, shared by the team ─────────────────
  // Opens on this browser's copy at once, then on what the database holds.
  // Every change is saved a moment after the last one; a pending save is sent
  // straight away if the tab is hidden or closed.
  const [settings, setSettings] = useState<MapSettings>(DEFAULT_SETTINGS)
  const [loaded, setLoaded] = useState(false)
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'failed' | 'offline'>('saved')
  const pending = useRef<MapSettings | null>(null)
  const skipNextSave = useRef(true)
  useEffect(() => {
    let alive = true
    const local = loadLocal(city.slug)
    if (local) setSettings(local)
    loadSaved(city.slug)
      .then((saved) => {
        if (!alive) return
        if (saved) { skipNextSave.current = true; setSettings(saved) }
        // Nothing in the database yet: what this browser had becomes the team's.
        else if (local) skipNextSave.current = false
        setLoaded(true)
      })
      .catch(() => { if (alive) { setSaveState('offline'); setLoaded(true) } })
    return () => { alive = false }
  }, [city.slug])

  const flush = useCallback(async (keepalive = false) => {
    const s = pending.current
    if (!s) return
    pending.current = null
    setSaveState('saving')
    try {
      await storeSaved(city.slug, s, keepalive)
      setSaveState(pending.current ? 'saving' : 'saved')
    } catch {
      pending.current = pending.current ?? s
      setSaveState('failed')
    }
  }, [city.slug])

  useEffect(() => {
    if (!loaded) return
    saveLocal(city.slug, settings)
    if (skipNextSave.current) { skipNextSave.current = false; return }
    pending.current = settings
    setSaveState('saving')
    const t = window.setTimeout(() => { void flush() }, 900)
    return () => window.clearTimeout(t)
  }, [loaded, city.slug, settings, flush])

  useEffect(() => {
    const now = () => { if (pending.current) void flush(true) }
    const onHide = () => { if (document.visibilityState === 'hidden') now() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', now)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', now)
      now() // leaving the page inside the app
    }
  }, [flush])

  const update = useCallback((patch: Partial<MapSettings>) => setSettings((s) => ({ ...s, ...patch })), [])
  const setRegion = useCallback((id: string, patch: RegionOverride | null) => setSettings((s) => {
    const regions = { ...s.regions }
    if (patch && Object.values(patch).some((v) => v !== undefined && v !== false)) regions[id] = patch
    else delete regions[id]
    return { ...s, regions }
  }), [])

  // ── Screen state ─────────────────────────────────────────────────────────
  const [selected, setSelected] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [listOpen, setListOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [basicsOpen, setBasicsOpen] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>('browse')
  const modeRef = useRef<Mode>('browse')
  modeRef.current = mode
  const [measure, setMeasure] = useState<LatLng[]>([])
  const [touring, setTouring] = useState(false)
  const [tourPaused, setTourPaused] = useState(false)
  const [tourIndex, setTourIndex] = useState(0)
  const [query, setQuery] = useState('')
  const [projects, setProjects] = useState<OurProject[]>([])
  const [loadNote, setLoadNote] = useState<string | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [canFullscreen, setCanFullscreen] = useState(false)
  const [wide, setWide] = useState(true)

  useEffect(() => {
    setCanFullscreen(!!document.fullscreenEnabled)
    const onFs = () => setFullscreen(!!document.fullscreenElement)
    const mq = window.matchMedia('(min-width: 1024px)')
    const onMq = () => setWide(mq.matches)
    onMq()
    document.addEventListener('fullscreenchange', onFs)
    mq.addEventListener('change', onMq)
    return () => { document.removeEventListener('fullscreenchange', onFs); mq.removeEventListener('change', onMq) }
  }, [])

  // The city with this screen's what-ifs applied: everything below reads this.
  const live = useMemo<CityMap>(() => ({
    ...city,
    regions: city.regions.map((r) => {
      const o = settings.regions[r.id]
      return o ? { ...r, verdict: o.verdict ?? r.verdict, type: o.type ?? r.type, outline: o.outline ?? r.outline } : r
    }),
  }), [city, settings.regions])
  const visible = useMemo(() => live.regions.filter((r) => !settings.regions[r.id]?.hidden), [live, settings.regions])

  // Our own stock in this city — read live, never copied. A property saved
  // with a Google Maps link is on the map the next time this screen is looked
  // at: on open, and again whenever the tab comes back into view.
  useEffect(() => {
    let alive = true
    const load = () => {
      adminGetAllBuildings()
        .then((rows) => { if (alive) { setProjects(projectsIn(city, rows as OurProject[])); setLoadNote(null) } })
        .catch(() => { if (alive) setLoadNote('Could not load our projects — the map still works.') })
    }
    load()
    const onVisible = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { alive = false; document.removeEventListener('visibilitychange', onVisible) }
  }, [city])

  const byRegion = useMemo(() => {
    const out = new Map<string, OurProject[]>()
    for (const p of projects) {
      const id = regionOf(live, p)
      if (id) out.set(id, [...(out.get(id) ?? []), p])
    }
    return out
  }, [live, projects])

  const region = visible.find((r) => r.id === selected) ?? null
  const unpinned = projects.filter((p) => !coordsOf(p))

  // Room the floating panels take, so a fitted area is not drawn under them.
  const padding = useCallback(() => {
    const left = wide && (listOpen || selected) && !touring ? 400 : 40
    const right = wide && settingsOpen ? 400 : 40
    const bottom = touring ? 200 : !wide && selected ? Math.round(window.innerHeight * 0.5) : 40
    return { paddingTopLeft: [left, 90] as [number, number], paddingBottomRight: [right, bottom] as [number, number] }
  }, [wide, listOpen, selected, settingsOpen, touring])

  const flyTo = (at: LatLng, zoom = 15) => map.current?.flyTo(at, Math.max(map.current.getZoom(), zoom), { duration: 0.6 })
  const openPin = (key: string, at: LatLng) => {
    const project = key.startsWith('project:')
    flyTo(at, project ? UNGROUP_AT : 15)
    // After the fly, and after the projects have regrouped for the new zoom.
    window.setTimeout(() => pins.current.get(key)?.openPopup(), 800)
  }
  const wholeCity = () => { setSelected(null); map.current?.flyTo(city.centre, city.zoom, { duration: 0.6 }) }

  // ── Build the map once ───────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false
    let created: LeafletMap | null = null
    void import('leaflet').then((mod) => {
      const L = (mod.default ?? mod) as typeof import('leaflet')
      if (cancelled || !holder.current || map.current) return
      leaflet.current = L

      created = L.map(holder.current, { center: city.centre, zoom: city.zoom, zoomControl: false, doubleClickZoom: true })
      map.current = created
      L.control.zoom({ position: 'bottomright' }).addTo(created)
      L.control.scale({ position: 'bottomright', imperial: false }).addTo(created)
      // Area names sit above the pins (markers are 600), under tooltips and
      // popups, and never catch a click — so a pin is never hidden by one
      // and a name is never hidden by a pin.
      const names = created.createPane('area-names')
      names.style.zIndex = '620'
      names.style.pointerEvents = 'none'

      created.on('click', (e) => {
        const at: LatLng = [e.latlng.lat, e.latlng.lng]
        if (modeRef.current === 'measure') setMeasure((m) => [...m, at])
        else if (modeRef.current === 'centre') {
          setSettings((s) => ({ ...s, rings: { ...s.rings, on: true, centre: at } }))
          setMode('browse')
        } else setSelected(null)
      })

      for (const r of city.regions) {
        const shape = L.polygon(r.outline, { color: '#fff', weight: 2, fillOpacity: 0.4 })
        shape.on('click', (e) => {
          if (modeRef.current !== 'browse') return // let the map's own click measure / place
          L.DomEvent.stopPropagation(e)
          setSelected(r.id)
        })
        shape.on('mouseover', () => setHovered(r.id))
        shape.on('mouseout', () => setHovered((h) => (h === r.id ? null : h)))
        shape.bindTooltip('', { sticky: true, direction: 'top', offset: [0, -8], opacity: 0.95 })
        shapes.current.set(r.id, shape)
        labels.current.set(r.id, L.marker(middle(r.outline), { pane: 'area-names', interactive: false, keyboard: false, icon: L.divIcon({ className: '', iconSize: [0, 0], html: '' }) }))
      }

      for (const kind of LAYERS) groups.current.set(kind, L.layerGroup())
      for (const p of city.points) {
        const m = L.marker(p.at, {
          icon: L.divIcon({ html: pinHtml(p.kind), className: '', iconSize: [24, 24], iconAnchor: [12, 12] }),
          title: p.name,
        }).bindPopup(
          `<div style="max-width:260px"><div style="font:600 10px system-ui;letter-spacing:.05em;text-transform:uppercase;color:${POINT_COLOUR[p.kind]}">${POINT_LABEL[p.kind]}</div>` +
          `<div style="font:600 14px/1.3 system-ui;color:#0f172a;margin:2px 0 5px">${esc(p.name)}</div>` +
          `<div style="font:13px/1.45 system-ui;color:#475569">${esc(p.note)}</div></div>`,
        )
        m.addTo(groups.current.get(p.kind) as LayerGroup)
        pins.current.set(`point:${p.id}`, m)
      }
      overlay.current = {
        rings: L.layerGroup().addTo(created),
        measure: L.layerGroup().addTo(created),
        handles: L.layerGroup().addTo(created),
      }
      setReady(true)
    })
    const pinStore = pins.current
    const shapeStore = shapes.current
    const labelStore = labels.current
    const groupStore = groups.current
    return () => {
      cancelled = true
      created?.remove()
      map.current = null
      tiles.current = null
      overlay.current = null
      shapeStore.clear()
      labelStore.clear()
      groupStore.clear()
      pinStore.clear()
    }
  }, [city])

  // ── Background map ───────────────────────────────────────────────────────
  useEffect(() => {
    const L = leaflet.current
    if (!ready || !L || !map.current) return
    const b = BASE_MAPS[settings.base]
    tiles.current?.remove()
    const opts = { maxZoom: 19, maxNativeZoom: b.nativeZoom, attribution: b.attribution }
    const background = L.tileLayer(b.url, opts)
    tiles.current = L.layerGroup([background]).addTo(map.current)
    background.bringToBack()
    // Names go above the areas' fill, so they stay readable through it.
    if (b.labelsUrl) {
      const pane = map.current.getPane('basemap-labels') ?? map.current.createPane('basemap-labels')
      pane.style.zIndex = '450'
      pane.style.pointerEvents = 'none'
      L.tileLayer(b.labelsUrl, { maxZoom: 19, maxNativeZoom: b.nativeZoom, pane: 'basemap-labels' }).addTo(tiles.current)
    }
  }, [ready, settings.base])

  // ── Areas: shape, colour, name, visibility ───────────────────────────────
  const dark = settings.base === 'dark' || settings.base === 'satellite'
  useEffect(() => {
    const L = leaflet.current
    if (!ready || !L || !map.current) return
    const focus = touring || settings.spotlight ? selected : null
    for (const r of live.regions) {
      const shape = shapes.current.get(r.id)
      const label = labels.current.get(r.id)
      if (!shape || !label) continue
      const hidden = !!settings.regions[r.id]?.hidden
      if (hidden) { shape.remove(); label.remove(); continue }
      if (!map.current.hasLayer(shape)) shape.addTo(map.current)
      // While its outline is being dragged the handles own the shape.
      if (editing !== r.id) shape.setLatLngs(r.outline)

      const on = r.id === selected
      const over = r.id === hovered
      const faded = !!focus && !on
      const base = settings.opacity
      shape.setStyle({
        fillColor: colourOf(r, settings),
        color: on ? (dark ? '#fff' : '#0f172a') : settings.borders ? '#ffffff' : colourOf(r, settings),
        weight: on ? 3.5 : over ? 3 : settings.borders ? 2 : 0.5,
        opacity: faded ? 0.35 : 1,
        fillOpacity: on ? Math.min(0.85, base + 0.2) : over ? Math.min(0.85, base + 0.15) : faded ? base * 0.25 : selected ? base * 0.7 : base,
        dashArray: editing === r.id ? '6 6' : undefined,
      })
      shape.setTooltipContent(
        `<b>${esc(r.name)}</b><br><span style="color:${VERDICT_COLOUR[r.verdict]};font-weight:600">${SHORT_VERDICT[r.verdict]}</span> · ${ZONE_LABEL[r.type]}`,
      )

      if (settings.labels && !(faded && settings.spotlight)) {
        label.setLatLng(middle(r.outline))
        label.setIcon(L.divIcon({ className: '', iconSize: [0, 0], html: labelHtml(shortName(r), on ? settings.labelSize + 2 : settings.labelSize, dark) }))
        if (!map.current.hasLayer(label)) label.addTo(map.current)
      } else label.remove()
    }
    if (selected) shapes.current.get(selected)?.bringToFront()
  }, [ready, live, settings, selected, hovered, editing, touring, dark])

  // Fly to the picked area.
  useEffect(() => {
    const shape = selected ? shapes.current.get(selected) : null
    if (!ready || !shape || !map.current || editing) return
    map.current.flyToBounds(shape.getBounds(), { ...padding(), maxZoom: 15, duration: 0.7 })
    // Only when the selection changes — not on every panel toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, selected])

  // ── Outline editing: drag corners, add on midpoints, remove on right-click ──
  useEffect(() => {
    const L = leaflet.current
    const handles = overlay.current?.handles
    if (!ready || !L || !handles) return
    handles.clearLayers()
    if (!editing) return
    const r = live.regions.find((x) => x.id === editing)
    const shape = shapes.current.get(editing)
    if (!r || !shape) return
    const pts: LatLng[] = r.outline.map((p) => [p[0], p[1]])
    shape.setLatLngs(pts)
    const base = settings.regions[editing] ?? {}
    const commit = (next: LatLng[]) => setRegion(editing, { ...base, outline: next })

    const dot = (size: number, fill: string) => L.divIcon({
      className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2],
      html: `<span style="display:block;width:${size}px;height:${size}px;border-radius:50%;background:${fill};border:2px solid #0f172a;box-shadow:0 1px 4px rgba(0,0,0,.4);cursor:grab"></span>`,
    })
    const mids: Marker[] = []
    const placeMids = () => mids.forEach((m, i) => {
      const a = pts[i]; const b = pts[(i + 1) % pts.length]
      m.setLatLng([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
    })

    pts.forEach((p, i) => {
      const m = L.marker(p, { draggable: true, icon: dot(14, '#fff'), zIndexOffset: 1000 })
      m.on('drag', (e) => {
        const ll = (e.target as Marker).getLatLng()
        pts[i] = [ll.lat, ll.lng]
        shape.setLatLngs(pts)
        placeMids()
      })
      m.on('dragend', () => commit(pts.map((x) => [Number(x[0].toFixed(5)), Number(x[1].toFixed(5))])))
      const remove = (e: { originalEvent?: Event }) => {
        e.originalEvent?.preventDefault()
        if (e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent)
        if (pts.length <= 3) return
        commit(pts.filter((_, j) => j !== i))
      }
      m.on('contextmenu', remove)
      m.on('dblclick', remove)
      m.addTo(handles)
    })
    pts.forEach((_, i) => {
      const m = L.marker([0, 0], { icon: dot(10, '#94a3b8'), zIndexOffset: 900 })
      m.on('click', (e) => {
        L.DomEvent.stopPropagation(e)
        const ll = m.getLatLng()
        const next = [...pts]
        next.splice(i + 1, 0, [Number(ll.lat.toFixed(5)), Number(ll.lng.toFixed(5))])
        commit(next)
      })
      mids.push(m)
      m.addTo(handles)
    })
    placeMids()
    // Rebuilt whenever the committed outline changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, editing, live])

  // ── Distance rings ───────────────────────────────────────────────────────
  useEffect(() => {
    const L = leaflet.current
    const group = overlay.current?.rings
    if (!ready || !L || !group) return
    group.clearLayers()
    if (!settings.rings.on) return
    const centre = settings.rings.centre ?? city.centre
    const ink = dark ? '#fff' : '#0f172a'
    const circles: Circle[] = settings.rings.km.map((km) =>
      L.circle(centre, { radius: km * 1000, color: ink, weight: 1.5, dashArray: '5 6', fill: false, interactive: false }))
    circles.forEach((c) => c.addTo(group))
    for (const km of settings.rings.km) {
      // Label each ring on its northern edge.
      const at: LatLng = [centre[0] + (km * 1000) / 111_320, centre[1]]
      L.marker(at, {
        interactive: false,
        icon: L.divIcon({ className: '', iconSize: [0, 0], html: `<span style="position:absolute;transform:translate(-50%,-50%);padding:2px 6px;border-radius:9px;background:${ink};color:${dark ? '#0f172a' : '#fff'};font:600 11px/1.2 system-ui;white-space:nowrap">${km} km</span>` }),
      }).addTo(group)
    }
    L.circleMarker(centre, { radius: 5, color: '#fff', weight: 2, fillColor: ink, fillOpacity: 1, interactive: false }).addTo(group)
  }, [ready, settings.rings, city.centre, dark])

  // ── Measuring ────────────────────────────────────────────────────────────
  const measured = useMemo(() => {
    const L = leaflet.current
    if (!L || measure.length < 2) return 0
    let m = 0
    for (let i = 1; i < measure.length; i++) m += L.latLng(measure[i - 1]).distanceTo(L.latLng(measure[i]))
    return m
  }, [measure])

  useEffect(() => {
    const L = leaflet.current
    const group = overlay.current?.measure
    if (!ready || !L || !group) return
    group.clearLayers()
    if (measure.length === 0) return
    const ink = dark ? '#fde047' : '#0f172a'
    L.polyline(measure, { color: ink, weight: 3, dashArray: '2 7', lineCap: 'round', interactive: false }).addTo(group)
    measure.forEach((p) => L.circleMarker(p, { radius: 5, color: '#fff', weight: 2, fillColor: ink, fillOpacity: 1, interactive: false }).addTo(group))
    if (measure.length > 1) {
      L.marker(measure[measure.length - 1], {
        interactive: false,
        icon: L.divIcon({ className: '', iconSize: [0, 0], html: `<span style="position:absolute;transform:translate(10px,-50%);padding:3px 8px;border-radius:10px;background:#0f172a;color:#fff;font:600 12px/1.2 system-ui;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.3)">${formatKm(measured)}</span>` }),
      }).addTo(group)
    }
  }, [ready, measure, measured, dark])

  // Cursor follows the tool.
  useEffect(() => {
    const el = holder.current
    if (el) el.style.cursor = mode === 'browse' ? '' : 'crosshair'
  }, [mode])

  // ── Our projects, grouped where they crowd ───────────────────────────────
  // Pins closer than CLUSTER_PX on screen become one numbered bubble; a click
  // zooms in until they come apart. Regrouped on every zoom.
  useEffect(() => {
    const L = leaflet.current
    const m0 = map.current
    const group = groups.current.get('projects')
    if (!ready || !L || !m0 || !group) return
    const placed = projects.flatMap((p) => { const at = coordsOf(p); return at ? [{ p, at }] : [] })

    const popupOf = (p: OurProject) => {
      const r = live.regions.find((x) => x.id === regionOf(live, p))
      return `<div style="max-width:250px"><div style="font:600 10px system-ui;letter-spacing:.05em;text-transform:uppercase;color:${PROJECT_COLOUR}">Our project${p.ref ? ` · ${esc(p.ref)}` : ''}</div>` +
        `<div style="font:600 14px/1.3 system-ui;color:#0f172a;margin:2px 0 6px">${esc(p.title)}</div>` +
        (r ? `<div style="font:12px system-ui;color:#475569;margin-bottom:8px">${esc(r.name)} · <b style="color:${VERDICT_COLOUR[r.verdict]}">${SHORT_VERDICT[r.verdict]}</b></div>` : '') +
        (settings.clientMode ? '' : `<a href="/admin/buildings/${encodeURIComponent(p.id)}" style="font:600 13px system-ui;color:${PROJECT_COLOUR}">Open the property →</a>`) +
        `</div>`
    }
    const listOf = (items: { p: OurProject }[], links: boolean) =>
      `<div style="max-width:260px"><div style="font:600 10px system-ui;letter-spacing:.05em;text-transform:uppercase;color:${PROJECT_COLOUR};margin-bottom:4px">${items.length} of our projects</div>` +
      items.slice(0, 8).map(({ p }) => `<div style="font:13px/1.5 system-ui;color:#0f172a">` +
        (links && !settings.clientMode ? `<a href="/admin/buildings/${encodeURIComponent(p.id)}" style="color:#0f172a">${esc(p.title)}</a>` : esc(p.title)) +
        (p.ref ? ` <span style="font:11px ui-monospace,monospace;color:#64748b">${esc(p.ref)}</span>` : '') + `</div>`).join('') +
      (items.length > 8 ? `<div style="font:12px system-ui;color:#64748b">and ${items.length - 8} more</div>` : '') + `</div>`

    const draw = () => {
      group.clearLayers()
      for (const k of [...pins.current.keys()]) if (k.startsWith('project:')) pins.current.delete(k)
      const zoom = m0.getZoom()
      const clusters: { pt: Point; items: typeof placed }[] = []
      for (const it of placed) {
        const pt = m0.project(it.at, zoom)
        const near = zoom < UNGROUP_AT ? clusters.find((c) => c.pt.distanceTo(pt) < CLUSTER_PX) : undefined
        if (near) near.items.push(it)
        else clusters.push({ pt, items: [it] })
      }
      for (const c of clusters) {
        if (c.items.length === 1) {
          const { p, at } = c.items[0]
          const m = L.marker(at, {
            icon: L.divIcon({ html: pinHtml('projects'), className: '', iconSize: [32, 26], iconAnchor: [16, 13] }),
            title: p.title,
            zIndexOffset: 500,
          }).bindPopup(popupOf(p))
          m.addTo(group)
          pins.current.set(`project:${p.id}`, m)
          continue
        }
        const bounds = L.latLngBounds(c.items.map((i) => i.at))
        const n = c.items.length
        const size = n < 5 ? 36 : n < 10 ? 42 : 48
        const m = L.marker(bounds.getCenter(), {
          icon: L.divIcon({ html: bubbleHtml(n, size), className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
          zIndexOffset: 600,
          keyboard: true,
          title: `${n} projects — click to zoom in`,
        })
        m.bindTooltip(listOf(c.items, false), { direction: 'top', offset: [0, -size / 2], opacity: 0.97 })
        m.on('click', () => {
          // Several projects on one spot never come apart: list them instead.
          const span = m0.project(bounds.getNorthEast(), UNGROUP_AT).distanceTo(m0.project(bounds.getSouthWest(), UNGROUP_AT))
          if (span < CLUSTER_PX / 2) { m.closeTooltip(); L.popup().setLatLng(bounds.getCenter()).setContent(listOf(c.items, true)).openOn(m0) }
          else m0.flyToBounds(bounds, { ...padding(), maxZoom: UNGROUP_AT, duration: 0.6 })
        })
        m.addTo(group)
        for (const { p } of c.items) pins.current.set(`project:${p.id}`, m)
      }
    }
    draw()
    m0.on('zoomend', draw)
    return () => { m0.off('zoomend', draw) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, live, projects, settings.clientMode])

  // ── Layer switches ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!ready || !map.current) return
    for (const kind of LAYERS) {
      const group = groups.current.get(kind)
      if (!group) continue
      if (settings.layers[kind]) group.addTo(map.current)
      else group.remove()
    }
  }, [ready, settings.layers])

  // ── Tour: one area after another, best first ─────────────────────────────
  const tourStops = useMemo(
    () => [...visible].sort((a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict)),
    [visible],
  )
  const startTour = () => {
    if (tourStops.length === 0) return
    setEditing(null); setMode('browse'); setListOpen(false); setSettingsOpen(false)
    setTourIndex(0); setTourPaused(false); setTouring(true)
    setSelected(tourStops[0].id)
  }
  const stopTour = useCallback(() => { setTouring(false); setTourPaused(false) }, [])
  const step = useCallback((d: number) => {
    setTourIndex((i) => {
      const n = (i + d + tourStops.length) % tourStops.length
      setSelected(tourStops[n]?.id ?? null)
      return n
    })
  }, [tourStops])
  useEffect(() => {
    if (!touring || tourPaused) return
    const t = window.setTimeout(() => step(1), settings.tourSeconds * 1000)
    return () => window.clearTimeout(t)
  }, [touring, tourPaused, tourIndex, settings.tourSeconds, step])

  // ── Keyboard ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.closest('input, select, textarea')) return
      if (e.key === 'Escape') {
        if (touring) stopTour()
        else if (mode !== 'browse') { setMode('browse'); setMeasure([]) }
        else if (editing) setEditing(null)
        else if (selected) setSelected(null)
        else if (settingsOpen) setSettingsOpen(false)
      } else if (touring && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        step(e.key === 'ArrowRight' ? 1 : -1)
      } else if (touring && e.key === ' ') {
        e.preventDefault(); setTourPaused((p) => !p)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [touring, mode, editing, selected, settingsOpen, step, stopTour])

  // ── Search: an area, a landmark, or one of our projects ──────────────────
  const found: Found[] = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    const out: Found[] = []
    for (const r of visible) {
      if ([r.name, ...(r.alsoCalled ?? [])].join(' ').toLowerCase().includes(q)) {
        out.push({ key: `r:${r.id}`, label: r.name, hint: SHORT_VERDICT[r.verdict], colour: VERDICT_COLOUR[r.verdict], go: () => setSelected(r.id) })
      }
    }
    for (const p of projects) {
      if (`${p.title} ${p.ref ?? ''} ${p.neighborhood ?? ''}`.toLowerCase().includes(q)) {
        const at = coordsOf(p)
        out.push({
          key: `p:${p.id}`, label: p.title, hint: p.ref ?? 'Our project', colour: PROJECT_COLOUR,
          go: () => {
            update({ layers: { ...settings.layers, projects: true } })
            if (at) openPin(`project:${p.id}`, at)
            else { const id = regionOf(live, p); if (id) setSelected(id) }
          },
        })
      }
    }
    for (const p of city.points) {
      if (p.name.toLowerCase().includes(q)) {
        out.push({
          key: `l:${p.id}`, label: p.name, hint: POINT_LABEL[p.kind], colour: POINT_COLOUR[p.kind],
          go: () => { update({ layers: { ...settings.layers, [p.kind]: true } }); openPin(`point:${p.id}`, p.at) },
        })
      }
    }
    return out.slice(0, 8)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, visible, projects, settings.layers])

  const counts = useMemo(() => Object.fromEntries(LAYERS.map((k) => [
    k, k === 'projects' ? projects.filter((p) => coordsOf(p)).length : city.points.filter((p) => p.kind === k).length,
  ])) as Record<LayerKey, number>, [projects, city.points])

  const legend = settings.colourBy === 'verdict'
    ? VERDICT_ORDER.filter((k) => visible.some((r) => r.verdict === k)).map((k) => ({ key: k, label: SHORT_VERDICT[k], colour: VERDICT_COLOUR[k] }))
    : settings.colourBy === 'type'
      ? (Object.keys(ZONE_LABEL) as ZoneType[]).filter((k) => visible.some((r) => r.type === k)).map((k) => ({ key: k, label: ZONE_LABEL[k], colour: ZONE_COLOUR[k] }))
      : []

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void document.documentElement.requestFullscreen?.()
  }

  const float = 'rounded-xl border border-slate-200/80 bg-white/95 shadow-lg shadow-slate-900/10 backdrop-blur'
  const tool = (on: boolean) => cn('pointer-events-auto inline-flex h-11 items-center gap-1.5 px-3 text-sm font-medium',
    on ? 'rounded-xl border border-slate-900 bg-slate-900 text-white shadow-lg shadow-slate-900/20' : cn(float, 'text-slate-700 hover:bg-white'))
  const leftPanel = !touring && (region || listOpen)
  const tourRegion = touring ? region : null

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div ref={holder} className="absolute inset-0 z-0" aria-label={`Map of ${city.city}`} />

      {/* ── Top bar ─────────────────────────────────────────────────────── */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-[1000] flex flex-wrap items-start gap-2">
        <div className={cn(float, 'pointer-events-auto flex h-11 items-center')}>
          <Link href="/admin" title="Back to the back office" aria-label="Back to the back office" className="flex h-11 w-11 items-center justify-center rounded-l-xl text-slate-600 hover:bg-slate-100">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="h-6 w-px bg-slate-200" />
          {CITY_MAPS.length > 1 ? (
            <select
              value={city.slug}
              onChange={(e) => { window.location.href = `/admin/city-maps/${e.target.value}` }}
              className="h-11 rounded-r-xl bg-transparent px-3 text-sm font-semibold text-slate-900 focus:outline-none"
              aria-label="City"
            >
              {CITY_MAPS.map((c) => <option key={c.slug} value={c.slug}>{c.city}</option>)}
            </select>
          ) : (
            <span className="px-3 text-sm font-semibold text-slate-900">{city.city}<span className="ml-1.5 font-normal text-slate-500">{city.country}</span></span>
          )}
        </div>

        {!touring && saveState !== 'saved' && (
          <button
            type="button"
            onClick={() => { if (saveState === 'failed') void flush() }}
            disabled={saveState !== 'failed'}
            title={saveState === 'offline' ? 'Could not load the saved map. Changes are kept on this device until it can be reached.' : undefined}
            className={cn(float, 'pointer-events-auto inline-flex h-11 items-center gap-2 px-3 text-xs font-medium',
              saveState === 'failed' ? 'text-red-700 hover:bg-red-50' : saveState === 'offline' ? 'text-amber-700' : 'text-slate-500')}
          >
            <span className={cn('h-2 w-2 rounded-full', saveState === 'failed' ? 'bg-red-600' : saveState === 'offline' ? 'bg-amber-500' : 'animate-pulse bg-slate-400')} />
            {saveState === 'saving' ? 'Saving…' : saveState === 'failed' ? 'Not saved — retry' : 'Saved map not loaded'}
          </button>
        )}

        {!touring && (
          <>
            <div className={cn(float, 'pointer-events-auto relative order-last w-full sm:order-none sm:w-72')}>
              <Search className="pointer-events-none absolute left-3 top-[22px] h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Find a project, area or landmark"
                aria-label="Find on the map"
                className="h-11 w-full rounded-xl bg-transparent pl-9 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
              {query && (
                <button type="button" onClick={() => setQuery('')} aria-label="Clear search" className="absolute right-0 top-0 flex h-11 w-10 items-center justify-center text-slate-400 hover:text-slate-700">
                  <X className="h-4 w-4" />
                </button>
              )}
              {found.length > 0 && (
                <ul className="max-h-72 overflow-y-auto border-t border-slate-100 py-1">
                  {found.map((f) => (
                    <li key={f.key}>
                      <button type="button" onClick={() => { f.go(); setQuery('') }} className="flex min-h-11 w-full items-center gap-2.5 px-3 text-left hover:bg-slate-50">
                        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: f.colour }} />
                        <span className="min-w-0 flex-1 truncate text-sm text-slate-900">{f.label}</span>
                        <span className="shrink-0 text-xs text-slate-500">{f.hint}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {query.trim().length >= 2 && found.length === 0 && (
                <p className="border-t border-slate-100 px-3 py-2.5 text-xs text-slate-500">Nothing by that name on this map.</p>
              )}
            </div>

            <button type="button" onClick={() => { setListOpen((o) => !o); setSelected(null) }} aria-pressed={listOpen && !region} className={tool(listOpen && !region)}>
              <List className="h-4 w-4" /><span className="hidden md:inline">Areas</span>
            </button>
          </>
        )}

        <div className="flex-1" />

        {!touring ? (
          <div className="pointer-events-auto flex flex-wrap justify-end gap-2">
            <div className={cn(float, 'hidden p-0.5 xl:inline-flex')} role="group" aria-label="Colour the areas by">
              {([['verdict', 'Where to invest'], ['type', 'Type of area']] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={settings.colourBy === k}
                  onClick={() => update({ colourBy: k })}
                  className={cn('h-10 rounded-[10px] px-3 text-sm font-medium', settings.colourBy === k ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100')}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => { if (mode === 'measure') { setMode('browse'); setMeasure([]) } else { setMode('measure'); setMeasure([]); setEditing(null) } }}
              aria-pressed={mode === 'measure'}
              className={tool(mode === 'measure')}
              title="Measure a distance"
            >
              <Ruler className="h-4 w-4" /><span className="hidden md:inline">Measure</span>
            </button>
            <button type="button" onClick={startTour} className={tool(false)} title="Present the areas one after another">
              <Play className="h-4 w-4" /><span className="hidden md:inline">Present</span>
            </button>
            <button type="button" onClick={() => setSettingsOpen((o) => !o)} aria-pressed={settingsOpen} className={tool(settingsOpen)} title="Map settings">
              <Settings2 className="h-4 w-4" /><span className="hidden md:inline">Settings</span>
            </button>
            {canFullscreen && (
              <button type="button" onClick={toggleFullscreen} className={tool(false)} title={fullscreen ? 'Leave full screen' : 'Full screen'} aria-label={fullscreen ? 'Leave full screen' : 'Full screen'}>
                {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
            )}
          </div>
        ) : (
          <button type="button" onClick={stopTour} className={tool(false)}>
            <X className="h-4 w-4" /> End presentation
          </button>
        )}
      </div>

      {/* ── Tool hints ──────────────────────────────────────────────────── */}
      {(mode !== 'browse' || editing) && !touring && (
        <div className="pointer-events-none absolute inset-x-0 top-20 z-[1000] flex justify-center px-3 sm:top-16">
          <div className="pointer-events-auto flex items-center gap-3 rounded-full bg-slate-900 py-1.5 pl-4 pr-1.5 text-sm text-white shadow-lg">
            {mode === 'measure' && (
              <>
                <span>{measure.length < 2 ? 'Click points on the map to measure' : <>Distance <b className="tabular-nums">{formatKm(measured)}</b></>}</span>
                {measure.length > 0 && <button type="button" onClick={() => setMeasure((m) => m.slice(0, -1))} className="rounded-full px-2.5 py-1 text-xs font-medium hover:bg-white/15">Undo</button>}
                <button type="button" onClick={() => { setMode('browse'); setMeasure([]) }} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-900">Done</button>
              </>
            )}
            {mode === 'centre' && (
              <>
                <span>Click the map where the rings should be centred</span>
                <button type="button" onClick={() => setMode('browse')} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-900">Cancel</button>
              </>
            )}
            {mode === 'browse' && editing && (
              <>
                <span>Reshaping <b>{shortName(live.regions.find((r) => r.id === editing) ?? city.regions[0])}</b> — drag the corners</span>
                <button type="button" onClick={() => setEditing(null)} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-900">Done</button>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── Left panel: the areas, or one area ──────────────────────────── */}
      {leftPanel && (
        <aside
          className={cn(float,
            'absolute z-[1000] overflow-y-auto',
            'inset-x-2 bottom-2 max-h-[52dvh] rounded-2xl',
            'lg:inset-x-auto lg:bottom-3 lg:left-3 lg:top-[68px] lg:max-h-none lg:w-[372px]')}
        >
          {region ? (
            <RegionCard
              region={region}
              ours={byRegion.get(region.id) ?? []}
              clientMode={settings.clientMode}
              onBack={() => setSelected(null)}
              onProject={(p) => { const at = coordsOf(p); if (at) openPin(`project:${p.id}`, at) }}
            />
          ) : (
            <div className="p-3">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Areas of {city.city}</h2>
                <button type="button" onClick={() => setListOpen(false)} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p className="mt-1 px-1 text-[13px] leading-snug text-slate-600">{city.intro}</p>
              <button
                type="button"
                aria-expanded={basicsOpen}
                onClick={() => setBasicsOpen((o) => !o)}
                className="mt-3 flex min-h-11 w-full items-center gap-2 rounded-lg bg-amber-50 px-3 text-left text-sm font-medium text-amber-900 hover:bg-amber-100"
              >
                <Lightbulb className="h-4 w-4 shrink-0" />
                <span className="flex-1">{city.city} in {city.howItWorks.length} points</span>
                <ChevronDown className={cn('h-4 w-4 transition-transform', basicsOpen && 'rotate-180')} />
              </button>
              {basicsOpen && (
                <ol className="mt-2 space-y-2 px-1">
                  {city.howItWorks.map((line, i) => (
                    <li key={i} className="flex gap-2 text-[13px] leading-snug text-slate-700">
                      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[10px] font-semibold text-white">{i + 1}</span>
                      {line}
                    </li>
                  ))}
                </ol>
              )}

              <ul className="mt-3">
                {VERDICT_ORDER.flatMap((v) => visible.filter((r) => r.verdict === v)).map((r) => {
                  const ours = byRegion.get(r.id)?.length ?? 0
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => setSelected(r.id)}
                        onMouseEnter={() => setHovered(r.id)}
                        onMouseLeave={() => setHovered(null)}
                        className={cn('flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 text-left', hovered === r.id ? 'bg-slate-100' : 'hover:bg-slate-50')}
                      >
                        <span className="h-3 w-3 shrink-0 rounded-sm" style={{ background: colourOf(r, settings) }} />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-900">{r.name}</span>
                        {ours > 0 && <span className="shrink-0 rounded-full px-1.5 py-0.5 text-xs font-semibold text-white" style={{ background: PROJECT_COLOUR }}>{ours}</span>}
                        <span className="shrink-0 text-xs text-slate-500">{settings.colourBy === 'type' ? ZONE_LABEL[r.type] : SHORT_VERDICT[r.verdict]}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>

              {!settings.clientMode && unpinned.length > 0 && (
                <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
                  <p className="text-xs font-medium text-amber-900">
                    {unpinned.length} project{unpinned.length === 1 ? ' has' : 's have'} no pin — paste a Google Maps link on the property:
                  </p>
                  <ul className="mt-1">
                    {unpinned.map((p) => (
                      <li key={p.id}>
                        <Link href={`/admin/buildings/${p.id}`} className="flex min-h-9 items-center gap-2 text-xs text-amber-900 underline-offset-2 hover:underline">
                          <span className="truncate">{p.title}</span>
                          {p.ref && <span className="shrink-0 font-mono">{p.ref}</span>}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {!settings.clientMode && loadNote && <p className="mt-3 px-1 text-xs text-slate-500">{loadNote}</p>}
              {!settings.clientMode && (
                <p className="mt-3 px-1 text-xs leading-snug text-slate-400">
                  Outlines are approximate, not legal boundaries. Notes reviewed {city.reviewed}; prices and yields come from the developer, not from here.
                </p>
              )}
            </div>
          )}
        </aside>
      )}

      {/* ── Right panel: settings ───────────────────────────────────────── */}
      {settingsOpen && !touring && (
        <aside className={cn(float, 'absolute bottom-2 right-2 top-2 z-[1001] w-[calc(100%-1rem)] max-w-[372px] overflow-hidden rounded-2xl lg:bottom-3 lg:right-3 lg:top-[68px]')}>
          <MapSettingsPanel
            city={city}
            settings={settings}
            update={update}
            setRegion={setRegion}
            editing={editing}
            onEdit={(id) => {
              setEditing(id)
              setMode('browse')
              if (id) {
                const shape = shapes.current.get(id)
                if (shape && map.current) map.current.flyToBounds(shape.getBounds(), { ...padding(), maxZoom: 16, duration: 0.6 })
              }
            }}
            onPickCentre={() => setMode((m) => (m === 'centre' ? 'browse' : 'centre'))}
            pickingCentre={mode === 'centre'}
            onClose={() => setSettingsOpen(false)}
            saveState={saveState}
            counts={counts}
            onReset={() => { setEditing(null); setSettings(DEFAULT_SETTINGS) }}
          />
        </aside>
      )}

      {/* ── Presentation caption ────────────────────────────────────────── */}
      {tourRegion && (
        <div className="pointer-events-none absolute inset-x-3 bottom-6 z-[1000] flex justify-center">
          <div className={cn(float, 'pointer-events-auto w-full max-w-2xl rounded-2xl p-5')}>
            <div className="flex items-start gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xl font-semibold text-slate-900 sm:text-2xl">{tourRegion.name}</h2>
                  <span className="rounded-full px-2.5 py-1 text-xs font-semibold text-white" style={{ background: VERDICT_COLOUR[tourRegion.verdict] }}>
                    {VERDICT_LABEL[tourRegion.verdict]}
                  </span>
                </div>
                <p className="mt-1.5 text-[15px] leading-snug text-slate-700">{tourRegion.summary}</p>
                <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
                  {tourRegion.strengths.slice(0, 2).map((t) => (
                    <li key={t} className="flex gap-2 text-sm leading-snug text-slate-800"><Check className="mt-0.5 h-4 w-4 shrink-0 text-green-700" />{t}</li>
                  ))}
                  {tourRegion.watchOuts.slice(0, 2).map((t) => (
                    <li key={t} className="flex gap-2 text-sm leading-snug text-slate-800"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />{t}</li>
                  ))}
                </ul>
              </div>
            </div>
            <div className="mt-4 flex items-center gap-2">
              <button type="button" onClick={() => step(-1)} aria-label="Previous area" className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"><SkipBack className="h-4 w-4" /></button>
              <button type="button" onClick={() => setTourPaused((p) => !p)} aria-label={tourPaused ? 'Play' : 'Pause'} className="flex h-10 w-10 items-center justify-center rounded-lg bg-slate-900 text-white">
                {tourPaused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
              </button>
              <button type="button" onClick={() => step(1)} aria-label="Next area" className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"><SkipForward className="h-4 w-4" /></button>
              <div className="ml-2 flex flex-1 gap-1">
                {tourStops.map((r, i) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => { setTourIndex(i); setSelected(r.id) }}
                    aria-label={r.name}
                    className="h-1.5 flex-1 rounded-full transition-colors"
                    style={{ background: i === tourIndex ? VERDICT_COLOUR[r.verdict] : '#e2e8f0' }}
                  />
                ))}
              </div>
              <span className="ml-2 text-xs tabular-nums text-slate-500">{tourIndex + 1} / {tourStops.length}</span>
            </div>
          </div>
        </div>
      )}

      {/* ── Bottom: legend and whole-city ───────────────────────────────── */}
      {!touring && !(region && !wide) && (
        <div className={cn('pointer-events-none absolute bottom-3 z-[999] flex max-w-[calc(100%-6rem)] flex-wrap items-end gap-2',
          leftPanel && wide ? 'left-[396px]' : 'left-3', leftPanel && !wide && 'hidden')}>
          {legend.length > 0 && (
            <div className={cn(float, 'pointer-events-auto flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2')}>
              {legend.map((l) => (
                <span key={l.key} className="inline-flex items-center gap-1.5 text-xs text-slate-700">
                  <span className="h-3 w-3 rounded-sm" style={{ background: l.colour, opacity: 0.85 }} />
                  {l.label}
                </span>
              ))}
            </div>
          )}
          <button type="button" onClick={wholeCity} className={cn(float, 'pointer-events-auto inline-flex h-9 items-center gap-1.5 px-3 text-xs font-medium text-slate-700')}>
            <LocateFixed className="h-3.5 w-3.5" /> Whole city
          </button>
        </div>
      )}
    </div>
  )
}

/** An area in a glance: verdict, who it suits, three reasons, three cautions. */
function RegionCard({
  region, ours, clientMode, onBack, onProject,
}: {
  region: CityRegion
  ours: OurProject[]
  clientMode: boolean
  onBack: () => void
  onProject: (p: OurProject) => void
}) {
  const [more, setMore] = useState(false)
  // A different area starts collapsed again.
  useEffect(() => setMore(false), [region.id])
  const strengths = more ? region.strengths : region.strengths.slice(0, 3)
  const watchOuts = more ? region.watchOuts : region.watchOuts.slice(0, 3)
  const hidden = region.strengths.length + region.watchOuts.length - 6

  return (
    <div className="p-4">
      <button type="button" onClick={onBack} className="-ml-1.5 inline-flex min-h-9 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800">
        <ChevronLeft className="h-4 w-4" /> All areas
      </button>

      <h2 className="mt-1 text-xl font-semibold leading-tight text-slate-900">{region.name}</h2>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <span className="rounded-full px-2.5 py-1 text-xs font-semibold text-white" style={{ background: VERDICT_COLOUR[region.verdict] }}>
          {VERDICT_LABEL[region.verdict]}
        </span>
        <span className="rounded-full border px-2.5 py-1 text-xs font-medium" style={{ borderColor: ZONE_COLOUR[region.type], color: ZONE_COLOUR[region.type] }}>
          {ZONE_LABEL[region.type]}
        </span>
      </div>
      <p className="mt-3 text-sm leading-snug text-slate-700">{region.summary}</p>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {region.bestFor.map((t) => <span key={t} className="rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-700">{t}</span>)}
      </div>

      <ul className="mt-3 space-y-1.5">
        {strengths.map((t) => (
          <li key={t} className="flex gap-2 text-[13px] leading-snug text-slate-800"><Check className="mt-0.5 h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />{t}</li>
        ))}
      </ul>
      <ul className="mt-2.5 space-y-1.5">
        {watchOuts.map((t) => (
          <li key={t} className="flex gap-2 text-[13px] leading-snug text-slate-800"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />{t}</li>
        ))}
      </ul>

      {more && (
        <dl className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-[13px] leading-snug">
          <div><dt className="text-xs font-semibold text-slate-500">For sale</dt><dd className="text-slate-700">{region.stock}</dd></div>
          <div><dt className="text-xs font-semibold text-slate-500">Who rents</dt><dd className="text-slate-700">{region.rental}</dd></div>
          <div><dt className="text-xs font-semibold text-slate-500">Background</dt><dd className="text-slate-700">{region.about}</dd></div>
          {region.alsoCalled && region.alsoCalled.length > 0 && (
            <div><dt className="text-xs font-semibold text-slate-500">Also called</dt><dd className="text-slate-700">{region.alsoCalled.join(' · ')}</dd></div>
          )}
        </dl>
      )}
      <button type="button" onClick={() => setMore((m) => !m)} className="mt-2 inline-flex min-h-9 items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900">
        {more ? 'Less' : `More${hidden > 0 ? ` (${hidden} more points, stock, rentals)` : ' (stock, rentals, background)'}`}
        <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', more && 'rotate-180')} />
      </button>

      <div className="mt-2 border-t border-slate-100 pt-3">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
          <Building2 className="h-3.5 w-3.5" style={{ color: PROJECT_COLOUR }} /> Our projects here{ours.length ? ` · ${ours.length}` : ''}
        </h3>
        {ours.length === 0 ? (
          <p className="mt-1 text-[13px] text-slate-500">None in the catalogue.</p>
        ) : (
          <ul className="mt-1">
            {ours.map((p) => (
              <li key={p.id} className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onProject(p)}
                  title="Show on the map"
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left text-sm text-slate-800 hover:bg-slate-50"
                >
                  <span className="min-w-0 flex-1 truncate">{p.title}</span>
                  {p.ref && <span className="shrink-0 font-mono text-xs text-slate-500">{p.ref}</span>}
                </button>
                {!clientMode && (
                  <Link href={`/admin/buildings/${p.id}`} className="flex min-h-11 shrink-0 items-center rounded-lg px-2 text-xs font-medium text-slate-500 hover:bg-slate-50 hover:text-slate-900">
                    Open
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
