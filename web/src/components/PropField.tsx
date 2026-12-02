import { useContext, useEffect, useState } from 'react'
import { api } from '../api'
import type { CatalogProp } from '../types'
import { ReadOnlyRun } from './ReadOnly'
import { TokenInput } from './TokenInput'
import { CheckboxGroup, isTemplate, KeyValueEditor, ListEditor, TableEditor } from './ValueEditors'

export type LiveSource = { piece: string; action: string; connectionId?: string; input: Record<string, unknown> }

type Props = { name: string; prop: CatalogProp; value: unknown; onChange: (value: unknown) => void; onRemove?: () => void; live?: LiveSource }

type Choices = { options: { label: string; value: unknown }[]; disabled: boolean; placeholder?: string }

export const HIDDEN_TYPES = new Set(['MARKDOWN'])
export const UNSUPPORTED_TYPES = new Set(['DYNAMIC', 'CUSTOM'])

function suggestion(prop: CatalogProp): string | undefined {
  const value = prop.defaultValue
  if (value === undefined || value === null || value === '' || typeof value === 'object') return undefined
  const option = prop.options?.find((candidate) => String(candidate.value) === String(value))
  return option ? option.label : String(value)
}

type Shape = 'table' | 'list' | 'pairs'

function shapeOf(prop: CatalogProp, name: string, value: unknown): Shape {
  const sample = value !== undefined && !isTemplate(value) ? value : prop.defaultValue
  if (Array.isArray(sample)) {
    return sample.length > 0 && sample.every((item) => item && typeof item === 'object' && !Array.isArray(item)) ? 'table' : 'list'
  }
  if (sample && typeof sample === 'object') return 'pairs'
  if (prop.type === 'ARRAY') return 'list'
  return /rows|array|list|items/i.test(`${name} ${prop.displayName ?? ''}`) ? 'table' : 'pairs'
}

function ModeSwitch({ useData, onChange }: { useData: boolean; onChange: (useData: boolean) => void }) {
  return (
    <div className="mode-switch">
      <button className={!useData ? 'is-on' : ''} onClick={() => onChange(false)}>
        Type it in
      </button>
      <button className={useData ? 'is-on' : ''} onClick={() => onChange(true)}>
        Use data from a step
      </button>
    </div>
  )
}

const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

function LiveChoices({ name, value, onChange, live, multiple, refreshers }: { name: string; value: unknown; onChange: (value: unknown) => void; live: LiveSource; multiple: boolean; refreshers?: string[] }) {
  const dependsOn = JSON.stringify((refreshers ?? []).map((key) => live.input[key] ?? null))
  const [useData, setUseData] = useState(isTemplate(value))
  const [choices, setChoices] = useState<Choices | null>(null)
  const [filter, setFilter] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let cancelled = false
    setChoices(null)
    api<Choices>('POST', `/v1/pieces/${live.piece}/actions/${live.action}/options`, { prop: name, connectionId: live.connectionId, input: live.input }).then(
      (result) => !cancelled && setChoices(result),
      (error: Error) => !cancelled && setChoices({ options: [], disabled: true, placeholder: error.message }),
    )
    return () => {
      cancelled = true
    }
  }, [live.piece, live.action, live.connectionId, name, reload, dependsOn])
  const visible = (choices?.options ?? []).filter((option) => !filter || `${option.label} ${String(option.value)}`.toLowerCase().includes(filter.toLowerCase()))
  const selected = multiple ? (Array.isArray(value) ? value : []) : []
  return (
    <>
      <div className="mode-switch">
        <button className={!useData ? 'is-on' : ''} onClick={() => (setUseData(false), onChange(undefined))}>
          Pick from the list
        </button>
        <button className={useData ? 'is-on' : ''} onClick={() => (setUseData(true), onChange(undefined))}>
          Use data from a step
        </button>
      </div>
      {useData ? (
        <TokenInput value={value} onChange={onChange} placeholder="Drag a value from the left" />
      ) : choices === null ? (
        <select disabled>
          <option>Loading choices…</option>
        </select>
      ) : choices.disabled || choices.options.length === 0 ? (
        <div className="notice">
          {choices.placeholder ?? 'No choices available.'}{' '}
          <button className="ghost" onClick={() => setReload(reload + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <>
          {choices.options.length > 15 ? <input className="choice-filter" placeholder={`Search ${choices.options.length} choices`} value={filter} onChange={(event) => setFilter(event.target.value)} /> : null}
          {multiple ? (
            <div className="checkbox-group choice-list">
              {visible.map((option, index) => (
                <label className="check" key={index}>
                  <input
                    type="checkbox"
                    checked={selected.some((item) => sameValue(item, option.value))}
                    onChange={(event) => {
                      const next = event.target.checked ? [...selected, option.value] : selected.filter((item) => !sameValue(item, option.value))
                      onChange(next.length ? next : undefined)
                    }}
                  />
                  {option.label}
                </label>
              ))}
            </div>
          ) : (
            <select
              value={String(visible.findIndex((option) => sameValue(option.value, value)))}
              onChange={(event) => onChange(event.target.value === '-1' ? undefined : visible[Number(event.target.value)]?.value)}
            >
              <option value="-1">{visible.some((option) => sameValue(option.value, value)) ? 'Choose…' : value !== undefined && value !== '' ? `Current: ${String(value)}` : 'Choose…'}</option>
              {visible.map((option, index) => (
                <option key={index} value={String(index)}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
        </>
      )}
    </>
  )
}

function StructuredField({ name, prop, value, onChange }: Props) {
  const [useData, setUseData] = useState(isTemplate(value))
  const shape = shapeOf(prop, name, value)
  return (
    <>
      <ModeSwitch
        useData={useData}
        onChange={(next) => {
          setUseData(next)
          onChange(undefined)
        }}
      />
      {useData ? (
        <TokenInput value={value} onChange={onChange} placeholder="Drag a list or group of fields from the left" />
      ) : shape === 'table' ? (
        <TableEditor value={value} onChange={onChange} />
      ) : shape === 'list' ? (
        <ListEditor value={value} onChange={onChange} />
      ) : (
        <KeyValueEditor value={value} onChange={onChange} keyLabel={/header/i.test(name) ? 'Header' : /param|query/i.test(name) ? 'Parameter' : 'Field'} />
      )}
    </>
  )
}

export function PropField({ name, prop, value, onChange, onRemove, live }: Props) {
  const source = useContext(ReadOnlyRun) ? undefined : live
  if (HIDDEN_TYPES.has(prop.type)) return null
  const label = prop.displayName ?? name
  const hint = suggestion(prop)
  let control: JSX.Element
  switch (prop.type) {
    case 'CHECKBOX':
      control = (
        <label className="switch">
          <input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} />
          <span>{value ? 'On' : 'Off'}</span>
          {prop.defaultValue !== undefined ? <span className="muted">(suggested: {prop.defaultValue ? 'on' : 'off'})</span> : null}
        </label>
      )
      break
    case 'STATIC_DROPDOWN':
      control = (
        <select
          value={value === undefined ? '' : String(value)}
          onChange={(event) => onChange(event.target.value === '' ? undefined : prop.options?.find((option) => String(option.value) === event.target.value)?.value ?? event.target.value)}
        >
          <option value="">{hint ? `Choose… (suggested: ${hint})` : 'Choose…'}</option>
          {prop.options?.map((option) => (
            <option key={String(option.value)} value={String(option.value)}>
              {option.label}
            </option>
          ))}
        </select>
      )
      break
    case 'STATIC_MULTI_SELECT_DROPDOWN':
      control = <CheckboxGroup options={prop.options ?? []} value={value} onChange={onChange} />
      break
    case 'ARRAY':
      control = prop.properties ? (
        <TableEditor value={value} onChange={onChange} fixedColumns={Object.entries(prop.properties).map(([key, item]) => ({ key, label: item.displayName ?? key, options: item.options }))} />
      ) : (
        <StructuredField name={name} prop={prop} value={value} onChange={onChange} />
      )
      break
    case 'OBJECT':
    case 'JSON':
      control = <StructuredField name={name} prop={prop} value={value} onChange={onChange} />
      break
    case 'MULTI_SELECT_DROPDOWN':
      control = source ? <LiveChoices name={name} value={value} onChange={onChange} live={source} multiple refreshers={prop.refreshers} /> : <ListEditor value={value} onChange={onChange} placeholder="Type a value" />
      break
    case 'DROPDOWN':
      control = source ? <LiveChoices name={name} value={value} onChange={onChange} live={source} multiple={false} refreshers={prop.refreshers} /> : <TokenInput value={value} onChange={onChange} placeholder={hint ?? 'Type the value'} />
      break
    case 'LONG_TEXT':
    case 'RICH_TEXT':
      control = <TokenInput value={value} onChange={onChange} placeholder={hint ?? 'Type text, or drag data from the left'} multiline />
      break
    case 'FILE':
      control = <TokenInput value={value} onChange={onChange} placeholder="Drag a file field from the left, or paste a link" />
      break
    case 'NUMBER':
      control = <TokenInput value={value} onChange={onChange} placeholder={hint ? `For example ${hint}` : 'A number, or drag a value from the left'} />
      break
    default:
      control = UNSUPPORTED_TYPES.has(prop.type) ? (
        <div className="muted notice">This setting is not available in this builder yet.</div>
      ) : (
        <TokenInput value={value} onChange={onChange} placeholder={hint ? `For example ${hint}` : 'Type text, or drag data from the left'} />
      )
  }
  return (
    <div className="field">
      <span className="field-label">
        {label}
        {prop.required ? <span className="required">*</span> : null}
        {onRemove ? (
          <button className="icon-button field-remove" title="Remove this option" onClick={onRemove}>
            ×
          </button>
        ) : null}
      </span>
      {control}
      {prop.description && !/[[{]\s*["{]/.test(prop.description) ? <span className="field-help">{prop.description}</span> : null}
    </div>
  )
}
