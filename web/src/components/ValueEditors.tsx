import { useEffect, useState } from 'react'
import { TokenInput } from './TokenInput'

const isTemplate = (value: unknown) => typeof value === 'string' && /\{\{[^{}]+\}\}/.test(value)

export function ListEditor({ value, onChange, placeholder }: { value: unknown; onChange: (value: unknown) => void; placeholder?: string }) {
  const items = Array.isArray(value) ? (value as unknown[]) : []
  return (
    <div className="list-editor">
      {items.map((item, index) => (
        <div className="list-row" key={index}>
          <TokenInput value={item} placeholder={placeholder ?? `Item ${index + 1}`} onChange={(next) => onChange(items.map((old, i) => (i === index ? next ?? '' : old)))} />
          <button className="icon-button" title="Remove" onClick={() => onChange(items.filter((_, i) => i !== index))}>
            ×
          </button>
        </div>
      ))}
      <button className="ghost add" onClick={() => onChange([...items, ''])}>
        + Add item
      </button>
    </div>
  )
}

type Row = { id: number; key: string; value: unknown }
let rowId = 0

function toRows(value: unknown): Row[] {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => ({ id: rowId++, key, value: item }))
  }
  return []
}

function fromRows(rows: Row[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const row of rows) {
    if (row.key.trim()) out[row.key.trim()] = row.value
  }
  return out
}

export function KeyValueEditor({ value, onChange, keyLabel = 'Name', valueLabel = 'Value' }: { value: unknown; onChange: (value: unknown) => void; keyLabel?: string; valueLabel?: string }) {
  const [rows, setRows] = useState<Row[]>(() => toRows(value))
  useEffect(() => {
    if (JSON.stringify(fromRows(rows)) !== JSON.stringify(value ?? {})) setRows(toRows(value))
  }, [value])
  const update = (next: Row[]) => {
    setRows(next)
    onChange(fromRows(next))
  }
  return (
    <div className="kv-editor">
      {rows.length > 0 ? (
        <div className="kv-head">
          <span>{keyLabel}</span>
          <span>{valueLabel}</span>
        </div>
      ) : null}
      {rows.map((row) => (
        <div className="kv-row" key={row.id}>
          <input value={row.key} placeholder={keyLabel} onChange={(event) => update(rows.map((item) => (item.id === row.id ? { ...item, key: event.target.value } : item)))} />
          {row.value !== null && typeof row.value === 'object' ? (
            <span className="muted kv-nested">Nested data ({Object.keys(row.value as object).length} fields)</span>
          ) : (
            <TokenInput value={row.value} placeholder={valueLabel} onChange={(next) => update(rows.map((item) => (item.id === row.id ? { ...item, value: next ?? '' } : item)))} />
          )}
          <button className="icon-button" title="Remove" onClick={() => update(rows.filter((item) => item.id !== row.id))}>
            ×
          </button>
        </div>
      ))}
      <button className="ghost add" onClick={() => update([...rows, { id: rowId++, key: '', value: '' }])}>
        + Add {keyLabel.toLowerCase()}
      </button>
    </div>
  )
}

export function TableEditor({ value, onChange, fixedColumns }: { value: unknown; onChange: (value: unknown) => void; fixedColumns?: { key: string; label: string; options?: { label: string; value: unknown }[] }[] }) {
  const rows = Array.isArray(value) ? (value as Record<string, unknown>[]).filter((row) => row && typeof row === 'object') : []
  const [freeColumns, setColumns] = useState<string[]>(() => Array.from(new Set(rows.flatMap((row) => Object.keys(row)))))
  const columns = fixedColumns ? fixedColumns.map((column) => column.key) : freeColumns
  const labelOf = (column: string) => fixedColumns?.find((item) => item.key === column)?.label ?? column
  const [newColumn, setNewColumn] = useState('')
  useEffect(() => {
    const fromValue = Array.from(new Set(rows.flatMap((row) => Object.keys(row))))
    if (!fixedColumns && fromValue.some((column) => !freeColumns.includes(column))) setColumns(Array.from(new Set([...freeColumns, ...fromValue])))
  }, [value])
  const write = (nextRows: Record<string, unknown>[]) => onChange(nextRows)
  const addColumn = () => {
    const name = newColumn.trim()
    if (!name || columns.includes(name)) return
    setColumns([...columns, name])
    setNewColumn('')
  }
  return (
    <div className="table-editor">
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column}>
                  {labelOf(column)}
                  {fixedColumns ? null : (
                    <button
                      className="icon-button"
                      title="Remove column"
                      onClick={() => {
                        setColumns(columns.filter((item) => item !== column))
                        write(rows.map(({ [column]: _removed, ...rest }) => rest))
                      }}
                    >
                      ×
                    </button>
                  )}
                </th>
              ))}
              {fixedColumns ? (
                <th />
              ) : (
                <th className="add-column">
                  <input value={newColumn} placeholder="New column" onChange={(event) => setNewColumn(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && addColumn()} />
                  <button className="ghost" onClick={addColumn}>
                    Add
                  </button>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {columns.map((column) => (
                  <td key={column}>
                    {fixedColumns?.find((item) => item.key === column)?.options ? (
                      <select value={row[column] === undefined ? '' : String(row[column])} onChange={(event) => write(rows.map((item, i) => (i === rowIndex ? { ...item, [column]: event.target.value || undefined } : item)))}>
                        <option value="">Choose…</option>
                        {fixedColumns.find((item) => item.key === column)!.options!.map((option) => (
                          <option key={String(option.value)} value={String(option.value)}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <TokenInput value={row[column]} onChange={(next) => write(rows.map((item, i) => (i === rowIndex ? { ...item, [column]: next ?? '' } : item)))} />
                    )}
                  </td>
                ))}
                <td>
                  <button className="icon-button" title="Remove row" onClick={() => write(rows.filter((_, i) => i !== rowIndex))}>
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button className="ghost add" disabled={columns.length === 0} onClick={() => write([...rows, Object.fromEntries(columns.map((column) => [column, '']))])}>
        + Add row
      </button>
      {columns.length === 0 ? <div className="muted">Add a column first, for example "name".</div> : null}
    </div>
  )
}

export function CheckboxGroup({ options, value, onChange }: { options: { label: string; value: unknown }[]; value: unknown; onChange: (value: unknown) => void }) {
  const selected = Array.isArray(value) ? (value as unknown[]).map(String) : []
  return (
    <div className="checkbox-group">
      {options.map((option) => {
        const key = String(option.value)
        return (
          <label key={key} className="check">
            <input
              type="checkbox"
              checked={selected.includes(key)}
              onChange={(event) => {
                const next = event.target.checked ? [...selected, key] : selected.filter((item) => item !== key)
                onChange(next.length ? options.filter((item) => next.includes(String(item.value))).map((item) => item.value) : undefined)
              }}
            />
            {option.label}
          </label>
        )
      })}
    </div>
  )
}

type InputKind = 'text' | 'number' | 'yesno' | 'list'
type InputRow = { id: number; key: string; kind: InputKind; value: unknown }

const kindOf = (value: unknown): InputKind => (Array.isArray(value) ? 'list' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'yesno' : 'text')

export function TestInputEditor({ value, onChange }: { value: Record<string, unknown>; onChange: (value: Record<string, unknown>) => void }) {
  const [rows, setRows] = useState<InputRow[]>(() => Object.entries(value).map(([key, item]) => ({ id: rowId++, key, kind: kindOf(item), value: item })))
  const update = (next: InputRow[]) => {
    setRows(next)
    onChange(Object.fromEntries(next.filter((row) => row.key.trim()).map((row) => [row.key.trim(), row.value])))
  }
  const setRow = (id: number, patch: Partial<InputRow>) => update(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  return (
    <div className="test-input">
      {rows.map((row) => (
        <div className="test-input-row" key={row.id}>
          <input value={row.key} placeholder="Field name" onChange={(event) => setRow(row.id, { key: event.target.value })} />
          <select
            value={row.kind}
            onChange={(event) => {
              const kind = event.target.value as InputKind
              setRow(row.id, { kind, value: kind === 'list' ? [] : kind === 'number' ? 0 : kind === 'yesno' ? false : '' })
            }}
          >
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="yesno">Yes / No</option>
            <option value="list">List</option>
          </select>
          <div className="test-input-value">
            {row.kind === 'text' ? <input value={String(row.value ?? '')} onChange={(event) => setRow(row.id, { value: event.target.value })} /> : null}
            {row.kind === 'number' ? <input type="number" value={Number(row.value ?? 0)} onChange={(event) => setRow(row.id, { value: Number(event.target.value) })} /> : null}
            {row.kind === 'yesno' ? (
              <label className="check">
                <input type="checkbox" checked={Boolean(row.value)} onChange={(event) => setRow(row.id, { value: event.target.checked })} /> {row.value ? 'Yes' : 'No'}
              </label>
            ) : null}
            {row.kind === 'list' ? (
              <div className="list-editor">
                {(row.value as unknown[]).map((item, index) => (
                  <div className="list-row" key={index}>
                    <input value={String(item ?? '')} onChange={(event) => setRow(row.id, { value: (row.value as unknown[]).map((old, i) => (i === index ? event.target.value : old)) })} />
                    <button className="icon-button" onClick={() => setRow(row.id, { value: (row.value as unknown[]).filter((_, i) => i !== index) })}>
                      ×
                    </button>
                  </div>
                ))}
                <button className="ghost add" onClick={() => setRow(row.id, { value: [...(row.value as unknown[]), ''] })}>
                  + Add item
                </button>
              </div>
            ) : null}
          </div>
          <button className="icon-button" title="Remove field" onClick={() => update(rows.filter((item) => item.id !== row.id))}>
            ×
          </button>
        </div>
      ))}
      <button className="ghost add" onClick={() => update([...rows, { id: rowId++, key: '', kind: 'text', value: '' }])}>
        + Add field
      </button>
    </div>
  )
}

export { isTemplate }
