import { visibleFields } from '@dsl'
import type { EventFilter, FieldMap, FieldSpec, InputField, Option, ScheduleSpec } from '@dsl'
import { CheckboxGroup } from '../ValueEditors'
import { EventFilterInput } from './EventFilterInput'
import { InputFieldsInput } from './InputFieldsInput'
import { ScheduleInput } from './ScheduleInput'

type Shape = Record<string, unknown>

const TIMEZONES = ['UTC', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles']

const blankToUndefined = (value: string) => (value === '' ? undefined : value)

export function Field({ label, help, required, children }: { label: string; help?: React.ReactNode; required?: boolean; children: React.ReactNode }) {
  return (
    <div className="field">
      <span className="field-label">
        {label}
        {required ? <span className="required">*</span> : null}
      </span>
      {children}
      {help ? <span className="field-help">{help}</span> : null}
    </div>
  )
}

function groupsOf(options: Option[]): [string | undefined, Option[]][] {
  const groups = new Map<string | undefined, Option[]>()
  for (const option of options) groups.set(option.group, [...(groups.get(option.group) ?? []), option])
  return Array.from(groups.entries())
}

export function FieldInput({ spec, value, onChange }: { spec: FieldSpec; value: unknown; onChange: (value: unknown) => void }) {
  switch (spec.type) {
    case 'text':
    case 'folder':
      if (spec.type === 'text' && spec.multiline) {
        return <textarea rows={spec.secret ? 6 : 4} placeholder={spec.placeholder} autoComplete="off" spellCheck={!spec.secret} value={String(value ?? '')} onChange={(event) => onChange(blankToUndefined(event.target.value))} />
      }
      return (
        <input
          type={spec.type === 'text' && spec.secret ? 'password' : 'text'}
          autoComplete="off"
          placeholder={spec.placeholder}
          value={String(value ?? '')}
          onChange={(event) => onChange(blankToUndefined(event.target.value))}
        />
      )
    case 'number':
      return (
        <div className="row compact">
          <input type="number" min={spec.min} max={spec.max} placeholder={spec.placeholder} value={value === undefined || value === null ? '' : String(value)} onChange={(event) => onChange(event.target.value === '' ? undefined : Number(event.target.value))} />
          {spec.unit ? <span className="muted">{spec.unit}</span> : null}
        </div>
      )
    case 'boolean':
      return spec.trueLabel && spec.falseLabel ? (
        <select value={value ? 'yes' : 'no'} onChange={(event) => onChange(event.target.value === 'yes')}>
          <option value="no">{spec.falseLabel}</option>
          <option value="yes">{spec.trueLabel}</option>
        </select>
      ) : (
        <label className="switch">
          <input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} />
          <span>{value ? 'Yes' : 'No'}</span>
        </label>
      )
    case 'select':
      return (
        <select value={String(value ?? '')} onChange={(event) => onChange(blankToUndefined(event.target.value))}>
          {!spec.required && spec.default === undefined ? <option value="">Choose…</option> : null}
          {spec.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )
    case 'multiSelect': {
      const picked = Array.isArray(value) ? (value as string[]) : []
      const groups = groupsOf(spec.options)
      if (groups.length === 1) return <CheckboxGroup options={spec.options} value={picked} onChange={(next) => onChange((next as string[] | undefined) ?? [])} />
      return (
        <div className="checkbox-groups">
          {groups.map(([group, options]) => (
            <div key={group ?? ''} className="checkbox-group-block">
              <span className="muted small">{group}</span>
              <CheckboxGroup
                options={options}
                value={picked.filter((item) => options.some((option) => option.value === item))}
                onChange={(next) => onChange([...picked.filter((item) => !options.some((option) => option.value === item)), ...((next as string[] | undefined) ?? [])])}
              />
            </div>
          ))}
        </div>
      )
    }
    case 'tags':
      return (
        <input
          placeholder={spec.placeholder}
          value={(Array.isArray(value) ? (value as string[]) : []).join(', ')}
          onChange={(event) => {
            const tags = event.target.value.split(',').map((tag) => tag.trim()).filter(Boolean)
            onChange(tags.length ? tags : undefined)
          }}
        />
      )
    case 'timezone': {
      const zone = String(value ?? 'UTC')
      const zones = TIMEZONES.includes(zone) ? TIMEZONES : [zone, ...TIMEZONES]
      return (
        <select value={zone} onChange={(event) => onChange(event.target.value)}>
          {zones.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>
      )
    }
    case 'schedule':
      return <ScheduleInput value={value as ScheduleSpec} onChange={onChange} />
    case 'inputFields':
      return <InputFieldsInput value={(value as InputField[] | undefined) ?? []} noun={spec.noun} onChange={onChange} />
    case 'eventFilter':
      return <EventFilterInput value={value as EventFilter | undefined} paths={spec.paths} onChange={onChange} />
    case 'object':
      return <FieldForm fields={spec.fields} value={(value as Shape | undefined) ?? {}} onChange={onChange} />
    case 'condition':
    case 'template':
    case 'record':
      return null
  }
}

export function FieldForm({ fields, value, onChange }: { fields: FieldMap; value: Shape; onChange: (value: Shape) => void }) {
  return (
    <>
      {visibleFields(fields, value).map(([key, spec]) => {
        const control = <FieldInput spec={spec} value={value[key]} onChange={(next) => onChange({ ...value, [key]: next })} />
        if (spec.type === 'object') {
          return (
            <div key={key}>
              <div className="section-title">{spec.label}</div>
              {control}
            </div>
          )
        }
        return (
          <Field key={key} label={spec.label} help={spec.help} required={spec.required}>
            {control}
          </Field>
        )
      })}
    </>
  )
}
