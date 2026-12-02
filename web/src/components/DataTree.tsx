import { ChevronDown, ChevronRight } from 'lucide-react'
import { useContext, useState } from 'react'
import { DataRoot, REF_MIME } from '../variables'
import { InsertContext } from './TokenInput'

const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$|^\d+$/

function childRef(parent: string, key: string, isArray: boolean) {
  return isArray ? `${parent}[${key}]` : `${parent}.${key}`
}

function typeGlyph(value: unknown): string {
  if (Array.isArray(value)) return '[ ]'
  if (value !== null && typeof value === 'object') return '{ }'
  if (typeof value === 'number') return '#'
  if (typeof value === 'boolean') return 'y/n'
  if (value === null || value === undefined) return '0'
  return 'T'
}

function preview(value: unknown): string {
  if (value === null || value === undefined) return 'empty'
  if (Array.isArray(value)) return `list of ${value.length}`
  if (typeof value === 'object') return `${Object.keys(value as object).length} fields`
  const text = String(value)
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

function Field({ name, value, refPath, depth, onPick }: { name: string; value: unknown; refPath: string | null; depth: number; onPick: (ref: string) => void }) {
  const isContainer = value !== null && typeof value === 'object'
  const [open, setOpen] = useState(depth < 1)
  const entries = isContainer ? Object.entries(value as Record<string, unknown>).slice(0, Array.isArray(value) ? 5 : 50) : []
  return (
    <div className="tree-node">
      <div
        className={`tree-row ${refPath ? 'draggable' : ''}`}
        draggable={Boolean(refPath)}
        onDragStart={(event) => {
          if (!refPath) return
          event.dataTransfer.setData(REF_MIME, refPath)
          event.dataTransfer.setData('text/plain', `{{${refPath}}}`)
          event.dataTransfer.effectAllowed = 'copy'
        }}
        onClick={() => (isContainer ? setOpen(!open) : refPath && onPick(refPath))}
        title={refPath ? 'Drag onto a setting, or click a setting first and then click here' : 'This field name cannot be used'}
      >
        {isContainer ? <span className="tree-toggle">{open ? <ChevronDown /> : <ChevronRight />}</span> : <span className="tree-toggle" />}
        <span className="tree-key">
          <span className="tree-type" aria-hidden="true">
            {typeGlyph(value)}
          </span>
          {/^\d+$/.test(name) ? `Item ${Number(name) + 1}` : name}
        </span>
        <span className="tree-value">{preview(value)}</span>
        {refPath && isContainer ? (
          <button
            className="tree-use"
            onClick={(event) => {
              event.stopPropagation()
              onPick(refPath)
            }}
          >
            use all
          </button>
        ) : null}
      </div>
      {isContainer && open ? (
        <div className="tree-children">
          {entries.map(([key, child]) => (
            <Field
              key={key}
              name={key}
              value={child}
              refPath={refPath && SAFE_KEY.test(key) ? childRef(refPath, key, Array.isArray(value)) : null}
              depth={depth + 1}
              onPick={onPick}
            />
          ))}
          {Array.isArray(value) && value.length > 5 ? <div className="muted tree-more">…and {value.length - 5} more</div> : null}
        </div>
      ) : null}
    </div>
  )
}

export function DataTree({ roots }: { roots: DataRoot[] }) {
  const { active } = useContext(InsertContext)
  const [notice, setNotice] = useState<string | null>(null)
  const pick = (ref: string) => {
    if (active) {
      active(ref)
      setNotice(null)
    } else {
      setNotice('Click into a setting first, or drag the field onto it.')
    }
  }
  return (
    <div className="data-tree">
      {notice ? <div className="banner error">{notice}</div> : null}
      {roots.map((root) => (
        <div key={root.ref} className="tree-root">
          <div
            className="tree-root-title draggable"
            draggable
            onDragStart={(event) => {
              event.dataTransfer.setData(REF_MIME, root.ref)
              event.dataTransfer.setData('text/plain', `{{${root.ref}}}`)
            }}
            onClick={() => pick(root.ref)}
            title="Drag to use all of it"
          >
            {root.title}
          </div>
          {root.hasData ? (
            root.data !== null && typeof root.data === 'object' ? (
              Object.entries(root.data as Record<string, unknown>)
                .slice(0, 50)
                .map(([key, value]) => (
                  <Field
                    key={key}
                    name={key}
                    value={value}
                    refPath={SAFE_KEY.test(key) ? childRef(root.ref, key, Array.isArray(root.data)) : null}
                    depth={0}
                    onPick={pick}
                  />
                ))
            ) : (
              <div className="tree-row draggable" draggable onDragStart={(event) => event.dataTransfer.setData(REF_MIME, root.ref)} onClick={() => pick(root.ref)}>
                <span className="tree-toggle" />
                <span className="tree-value">{preview(root.data)}</span>
              </div>
            )
          ) : (
            <div className="muted tree-empty">{root.hint ?? 'No data yet'}</div>
          )}
        </div>
      ))}
    </div>
  )
}
