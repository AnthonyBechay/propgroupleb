'use client'

import { useState } from 'react'
import { Check, ChevronDown, Copy, Crosshair, Eye, EyeOff, Pencil, RotateCcw, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  POINT_COLOUR, POINT_LABEL, VERDICT_COLOUR, ZONE_COLOUR, ZONE_LABEL,
  type CityMap, type Verdict, type ZoneType,
} from '@/lib/city-maps'
import { BASE_MAPS, LAYERS, type BaseMap, type ColourBy, type LayerKey, type MapSettings, type RegionOverride } from './map-settings'

export const SHORT_VERDICT: Record<Verdict, string> = {
  strong: 'Recommend', selective: 'Pick well', caution: 'Right buyer only', avoid: 'Avoid',
}
export const PROJECT_COLOUR = '#c2410c'
/** "One colour" mode: every area the same, so a custom colour or the spotlight does the talking. */
export const PLAIN_COLOUR = '#475569'
export const layerColour = (k: LayerKey) => (k === 'projects' ? PROJECT_COLOUR : POINT_COLOUR[k])
export const layerLabel = (k: LayerKey) => (k === 'projects' ? 'Our projects' : POINT_LABEL[k])

const RING_CHOICES = [0.5, 1, 2, 3, 5, 10]

export function MapSettingsPanel({
  city, settings, update, setRegion, editing, onEdit, onPickCentre, pickingCentre, onClose, counts, onReset, saveState,
}: {
  saveState: 'saved' | 'saving' | 'failed' | 'offline'
  city: CityMap
  settings: MapSettings
  update: (patch: Partial<MapSettings>) => void
  setRegion: (id: string, patch: RegionOverride | null) => void
  editing: string | null
  onEdit: (id: string | null) => void
  onPickCentre: () => void
  pickingCentre: boolean
  onClose: () => void
  counts: Record<LayerKey, number>
  onReset: () => void
}) {
  const [open, setOpen] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const edited = city.regions.filter((r) => settings.regions[r.id]?.outline)

  const copyOutlines = async () => {
    const text = edited
      .map((r) => `// ${r.name}\n${r.id}: outline: [\n  ${(settings.regions[r.id]?.outline ?? []).map(([a, b]) => `[${a.toFixed(4)}, ${b.toFixed(4)}]`).join(', ')},\n],`)
      .join('\n\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard refused: nothing to do */ }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Map settings</h2>
          <p className="text-xs text-slate-500">
            {saveState === 'saving' ? 'Saving…' : saveState === 'failed' ? 'Not saved yet — will retry on the next change.' : saveState === 'offline' ? 'Could not reach the server: kept on this device for now.' : 'Saved for the whole team. Opens the same next time.'}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close settings" className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4">
        {/* ── Look ──────────────────────────────────────────────────── */}
        <Section title="Background">
          <div className="grid grid-cols-4 gap-1.5">
            {(Object.keys(BASE_MAPS) as BaseMap[]).map((b) => (
              <Choice key={b} on={settings.base === b} onClick={() => update({ base: b })}>{BASE_MAPS[b].label}</Choice>
            ))}
          </div>
        </Section>

        <Section title="Colour the areas by">
          <div className="grid grid-cols-3 gap-1.5">
            {([['verdict', 'Where to invest'], ['type', 'Type of area'], ['plain', 'One colour']] as [ColourBy, string][]).map(([k, label]) => (
              <Choice key={k} on={settings.colourBy === k} onClick={() => update({ colourBy: k })}>{label}</Choice>
            ))}
          </div>
          <Slider label="Fill strength" value={settings.opacity} min={0.05} max={0.85} step={0.05} show={`${Math.round(settings.opacity * 100)}%`} onChange={(v) => update({ opacity: v })} />
          <Toggle label="Outlines" on={settings.borders} onChange={(v) => update({ borders: v })} />
          <Toggle label="Area names on the map" on={settings.labels} onChange={(v) => update({ labels: v })} />
          {settings.labels && (
            <Slider label="Name size" value={settings.labelSize} min={10} max={20} step={1} show={`${settings.labelSize}px`} onChange={(v) => update({ labelSize: v })} />
          )}
          <Toggle label="Spotlight the picked area" hint="Fades every other area when you pick one." on={settings.spotlight} onChange={(v) => update({ spotlight: v })} />
        </Section>

        <Section title="Presenting">
          <Toggle label="Client view" hint="Hides admin links, missing-pin warnings and notes about the data." on={settings.clientMode} onChange={(v) => update({ clientMode: v })} />
          <Slider label="Tour: seconds per area" value={settings.tourSeconds} min={4} max={20} step={1} show={`${settings.tourSeconds}s`} onChange={(v) => update({ tourSeconds: v })} />
        </Section>

        <Section title="Show on the map">
          <div className="space-y-0.5">
            {LAYERS.map((k) => (
              <label key={k} className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-1.5 hover:bg-slate-50">
                <input
                  type="checkbox"
                  checked={settings.layers[k]}
                  onChange={() => update({ layers: { ...settings.layers, [k]: !settings.layers[k] } })}
                  className="h-4 w-4 rounded border-slate-300"
                />
                <span className="h-3 w-3 rounded-full" style={{ background: layerColour(k) }} />
                <span className="flex-1 text-sm text-slate-800">{layerLabel(k)}</span>
                <span className="text-xs tabular-nums text-slate-400">{counts[k]}</span>
              </label>
            ))}
          </div>
        </Section>

        <Section title="Distance rings">
          <Toggle label="Show rings" hint="Circles around one point — “everything inside 2 km of Europe Square”." on={settings.rings.on} onChange={(v) => update({ rings: { ...settings.rings, on: v } })} />
          {settings.rings.on && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {RING_CHOICES.map((km) => {
                  const on = settings.rings.km.includes(km)
                  return (
                    <Choice
                      key={km}
                      on={on}
                      onClick={() => update({ rings: { ...settings.rings, km: on ? settings.rings.km.filter((x) => x !== km) : [...settings.rings.km, km].sort((a, b) => a - b) } })}
                    >
                      {km} km
                    </Choice>
                  )
                })}
              </div>
              <div className="flex gap-1.5">
                <select
                  value=""
                  onChange={(e) => {
                    const p = city.points.find((x) => x.id === e.target.value)
                    if (p) update({ rings: { ...settings.rings, centre: p.at } })
                  }}
                  className="h-10 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
                  aria-label="Centre the rings on a landmark"
                >
                  <option value="">Centre on a landmark…</option>
                  {city.points.filter((p) => p.kind !== 'risk' && p.kind !== 'opportunity').map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={onPickCentre}
                  className={cn('inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-sm font-medium',
                    pickingCentre ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-700 hover:bg-slate-50')}
                >
                  <Crosshair className="h-4 w-4" /> {pickingCentre ? 'Click the map' : 'Pick'}
                </button>
              </div>
            </>
          )}
        </Section>

        {/* ── Areas ─────────────────────────────────────────────────── */}
        <Section title="Areas" hint="Hide one, change its colour or verdict, or drag its outline. Saved for everyone; reset an area to go back to the city file.">
          <ul className="space-y-1">
            {city.regions.map((base) => {
              const o = settings.regions[base.id] ?? {}
              const verdict = o.verdict ?? base.verdict
              const type = o.type ?? base.type
              const changed = Object.keys(o).length > 0
              const expanded = open === base.id
              return (
                <li key={base.id} className={cn('rounded-lg border', editing === base.id ? 'border-slate-900' : 'border-slate-200')}>
                  <div className="flex items-center gap-1 pl-2">
                    <button
                      type="button"
                      onClick={() => setRegion(base.id, { ...o, hidden: !o.hidden })}
                      aria-label={o.hidden ? `Show ${base.name}` : `Hide ${base.name}`}
                      className="flex h-10 w-8 shrink-0 items-center justify-center text-slate-400 hover:text-slate-800"
                    >
                      {o.hidden ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                    <button type="button" onClick={() => setOpen(expanded ? null : base.id)} className="flex min-h-10 min-w-0 flex-1 items-center gap-2 text-left">
                      <span className="h-3 w-3 shrink-0 rounded-sm" style={{ background: o.colour ?? (settings.colourBy === 'type' ? ZONE_COLOUR[type] : settings.colourBy === 'plain' ? PLAIN_COLOUR : VERDICT_COLOUR[verdict]) }} />
                      <span className={cn('min-w-0 flex-1 truncate text-sm', o.hidden ? 'text-slate-400 line-through' : 'text-slate-800')}>{base.name}</span>
                      {changed && <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-800">Edited</span>}
                      <ChevronDown className={cn('mr-2 h-4 w-4 shrink-0 text-slate-400 transition-transform', expanded && 'rotate-180')} />
                    </button>
                  </div>
                  {expanded && (
                    <div className="space-y-2.5 border-t border-slate-100 px-3 py-3">
                      <Field label="Verdict">
                        <select
                          value={verdict}
                          onChange={(e) => setRegion(base.id, { ...o, verdict: e.target.value as Verdict })}
                          className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                        >
                          {(Object.keys(SHORT_VERDICT) as Verdict[]).map((v) => <option key={v} value={v}>{SHORT_VERDICT[v]}</option>)}
                        </select>
                      </Field>
                      <Field label="Type">
                        <select
                          value={type}
                          onChange={(e) => setRegion(base.id, { ...o, type: e.target.value as ZoneType })}
                          className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                        >
                          {(Object.keys(ZONE_LABEL) as ZoneType[]).map((t) => <option key={t} value={t}>{ZONE_LABEL[t]}</option>)}
                        </select>
                      </Field>
                      <Field label="Colour">
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={o.colour ?? (settings.colourBy === 'type' ? ZONE_COLOUR[type] : settings.colourBy === 'plain' ? PLAIN_COLOUR : VERDICT_COLOUR[verdict])}
                            onChange={(e) => setRegion(base.id, { ...o, colour: e.target.value })}
                            className="h-9 w-12 cursor-pointer rounded border border-slate-200 bg-white"
                            aria-label={`Colour of ${base.name}`}
                          />
                          {o.colour ? (
                            <button type="button" onClick={() => { const { colour: _c, ...rest } = o; void _c; setRegion(base.id, rest) }} className="text-xs font-medium text-slate-500 hover:text-slate-900">
                              Use the automatic colour
                            </button>
                          ) : <span className="text-xs text-slate-400">Automatic</span>}
                        </div>
                      </Field>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => onEdit(editing === base.id ? null : base.id)}
                          className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold',
                            editing === base.id ? 'bg-slate-900 text-white' : 'border border-slate-200 text-slate-700 hover:bg-slate-50')}
                        >
                          {editing === base.id ? <><Check className="h-3.5 w-3.5" /> Done shaping</> : <><Pencil className="h-3.5 w-3.5" /> Reshape outline</>}
                        </button>
                        {changed && (
                          <button
                            type="button"
                            onClick={() => { if (editing === base.id) onEdit(null); setRegion(base.id, null) }}
                            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-medium text-slate-600 hover:bg-slate-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" /> Reset area
                          </button>
                        )}
                      </div>
                      {editing === base.id && (
                        <p className="text-xs leading-snug text-slate-500">
                          Drag the white dots. Click a small dot between two corners to add one; right-click (or double-click) a corner to remove it.
                        </p>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          {edited.length > 0 && (
            <button type="button" onClick={copyOutlines} className="mt-2 inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-medium text-slate-700 hover:bg-slate-50">
              {copied ? <Check className="h-3.5 w-3.5 text-green-700" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : `Copy edited outlines (${edited.length}) for the city file`}
            </button>
          )}
        </Section>
      </div>

      <div className="border-t border-slate-100 px-4 py-3">
        <button type="button" onClick={onReset} className="inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <RotateCcw className="h-4 w-4" /> Reset everything to the city file
        </button>
      </div>
    </div>
  )
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
      {hint && <p className="mt-0.5 text-xs leading-snug text-slate-400">{hint}</p>}
      <div className="mt-2 space-y-2">{children}</div>
    </section>
  )
}

function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn('min-h-9 rounded-lg px-2 text-xs font-medium', on ? 'bg-slate-900 text-white' : 'border border-slate-200 text-slate-700 hover:bg-slate-50')}
    >
      {children}
    </button>
  )
}

function Toggle({ label, hint, on, onChange }: { label: string; hint?: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 py-0.5">
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-slate-800">{label}</span>
        {hint && <span className="block text-xs leading-snug text-slate-400">{hint}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        onClick={() => onChange(!on)}
        className={cn('relative mt-0.5 h-6 w-10 shrink-0 rounded-full transition-colors', on ? 'bg-slate-900' : 'bg-slate-300')}
      >
        <span className={cn('absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all', on ? 'left-[18px]' : 'left-0.5')} />
      </button>
    </label>
  )
}

function Slider({ label, value, min, max, step, show, onChange }: {
  label: string; value: number; min: number; max: number; step: number; show: string; onChange: (v: number) => void
}) {
  return (
    <label className="block">
      <span className="flex items-center justify-between text-sm text-slate-800">
        {label}<span className="text-xs tabular-nums text-slate-500">{show}</span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="mt-1 w-full accent-slate-900" />
    </label>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[64px_1fr] items-center gap-2">
      <span className="text-xs font-medium text-slate-500">{label}</span>
      {children}
    </div>
  )
}
