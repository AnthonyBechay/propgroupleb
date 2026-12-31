'use client'

/** The type and size fields, shared by the first unit (create) and the unit panel (edit). */

import { Field, NumberInput, SelectInput } from '@/components/admin/ui/form'
import { applyUnitType, isResidential, typeDef, unitTypeChoice, unitTypeChoiceLabel, unitTypeGroups } from '@/lib/property-types'

export function UnitTypeField({
  kind, bedrooms, onChange, disabled,
}: {
  kind: string
  bedrooms: string
  onChange: (next: { kind: string; bedrooms: string; label: string }) => void
  disabled?: boolean
}) {
  const choice = unitTypeChoice(kind, bedrooms)
  return (
    <Field label="Type">
      <SelectInput
        value={choice}
        onChange={(e) => onChange({ ...applyUnitType(e.target.value, bedrooms), label: unitTypeChoiceLabel(e.target.value) })}
        disabled={disabled}
      >
        {unitTypeGroups(choice).map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.values.map((v) => <option key={v} value={v}>{unitTypeChoiceLabel(v)}</option>)}
          </optgroup>
        ))}
      </SelectInput>
    </Field>
  )
}

export interface AreaState {
  areaSqm: string
  livingAreaSqm: string
  balconyAreaSqm: string
}

export const EMPTY_AREA: AreaState = { areaSqm: '', livingAreaSqm: '', balconyAreaSqm: '' }

/** The total follows the two parts once the living area is known. */
function withTotal(area: AreaState): AreaState {
  if (area.livingAreaSqm === '') return area
  const total = Math.round((Number(area.livingAreaSqm) + (Number(area.balconyAreaSqm) || 0)) * 100) / 100
  return { ...area, areaSqm: String(total) }
}

const num = (v: string) => (v === '' ? null : Number(v))

/** What the API is sent. A shop or a plot has one area and no split. */
export const areaPayload = (kind: string, a: AreaState) => ({
  areaSqm: num(a.areaSqm),
  livingAreaSqm: isResidential(kind) ? num(a.livingAreaSqm) : null,
  balconyAreaSqm: isResidential(kind) ? num(a.balconyAreaSqm) : null,
})

/**
 * Living area + balcony = the total, and the total is what the client pays for:
 * the price per m² is the same for both. A unit saved before the split has only
 * a total, which stays editable until its living area is entered.
 */
export function AreaFields({
  kind, value, onChange, required, disabled,
}: {
  kind: string
  value: AreaState
  onChange: (next: AreaState) => void
  required?: boolean
  disabled?: boolean
}) {
  const label = typeDef(kind).areaLabel.replace(' (m²)', '')
  const total = (split: boolean) => (
    <Field label={split ? 'Total area' : label} required={required} optional={!required} hint={split ? 'Price per m² is charged on this.' : undefined}>
      <NumberInput
        min="0" step="any" unit="m²" value={value.areaSqm}
        onChange={(e) => onChange({ ...value, areaSqm: e.target.value })}
        readOnly={split && value.livingAreaSqm !== ''}
        className={split && value.livingAreaSqm !== '' ? 'bg-slate-100 font-semibold' : undefined}
        placeholder={split ? '45' : '120'} disabled={disabled}
      />
    </Field>
  )
  if (!isResidential(kind)) return total(false)
  return (
    <>
      <Field label="Living area" optional>
        <NumberInput
          min="0" step="any" unit="m²" value={value.livingAreaSqm}
          onChange={(e) => onChange(withTotal({ ...value, livingAreaSqm: e.target.value }))}
          placeholder="38" disabled={disabled}
        />
      </Field>
      <Field label="Balcony area" optional>
        <NumberInput
          min="0" step="any" unit="m²" value={value.balconyAreaSqm}
          onChange={(e) => onChange(withTotal({ ...value, balconyAreaSqm: e.target.value }))}
          placeholder="7" disabled={disabled}
        />
      </Field>
      {total(true)}
    </>
  )
}
