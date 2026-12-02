import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react'
import { labelForRef, REF_MIME } from '../variables'
import { ReadOnlyRun } from './ReadOnly'

type Inserter = (ref: string) => void

type InsertContextValue = { active: Inserter | null; setActive: (inserter: Inserter | null) => void }

export const InsertContext = createContext<InsertContextValue>({ active: null, setActive: () => undefined })

export function InsertProvider({ children }: { children: React.ReactNode }) {
  const [active, setActiveState] = useState<Inserter | null>(null)
  const setActive = useCallback((inserter: Inserter | null) => setActiveState(() => inserter), [])
  return <InsertContext.Provider value={{ active, setActive }}>{children}</InsertContext.Provider>
}

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g

function makeChip(ref: string): HTMLSpanElement {
  const chip = document.createElement('span')
  chip.className = 'chip'
  chip.contentEditable = 'false'
  chip.dataset.ref = ref
  chip.title = `{{${ref}}}`
  chip.textContent = labelForRef(ref)
  const remove = document.createElement('span')
  remove.className = 'chip-remove'
  remove.textContent = '×'
  remove.dataset.remove = 'true'
  chip.appendChild(remove)
  return chip
}

function render(element: HTMLElement, value: string) {
  element.replaceChildren()
  let last = 0
  for (const match of value.matchAll(TOKEN)) {
    if (match.index! > last) element.appendChild(document.createTextNode(value.slice(last, match.index)))
    element.appendChild(makeChip(match[1]))
    last = match.index! + match[0].length
  }
  if (last < value.length) element.appendChild(document.createTextNode(value.slice(last)))
}

function serialize(node: Node, isRoot = true): string {
  let out = ''
  node.childNodes.forEach((child, index) => {
    if (child.nodeType === Node.TEXT_NODE) {
      out += (child.textContent ?? '').replace(/ /g, ' ')
    } else if (child instanceof HTMLElement) {
      if (child.dataset.ref) {
        out += `{{${child.dataset.ref}}}`
      } else if (child.tagName === 'BR') {
        out += '\n'
      } else {
        out += (index > 0 || !isRoot ? '\n' : '') + serialize(child, false)
      }
    }
  })
  return out
}

type Props = {
  value: unknown
  onChange: (value: string | undefined) => void
  placeholder?: string
  multiline?: boolean
}

export function TokenInput({ value, onChange, placeholder, multiline }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const lastEmitted = useRef<string | undefined>(undefined)
  const savedRange = useRef<Range | null>(null)
  const { setActive } = useContext(InsertContext)
  const readOnly = Boolean(useContext(ReadOnlyRun))
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : String(value)

  useLayoutEffect(() => {
    if (ref.current && text !== lastEmitted.current) {
      render(ref.current, text)
      lastEmitted.current = text
    }
  }, [text])

  const emit = useCallback(() => {
    if (!ref.current) return
    const next = serialize(ref.current)
    lastEmitted.current = next
    onChange(next === '' ? undefined : next)
  }, [onChange])

  const saveSelection = () => {
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0 && ref.current?.contains(selection.anchorNode)) {
      savedRange.current = selection.getRangeAt(0).cloneRange()
    }
  }

  const insert = useCallback(
    (tokenRef: string) => {
      const element = ref.current
      if (!element) return
      const chip = makeChip(tokenRef)
      const range = savedRange.current && element.contains(savedRange.current.startContainer) ? savedRange.current : null
      if (range) {
        range.deleteContents()
        range.insertNode(chip)
        range.setStartAfter(chip)
        range.collapse(true)
        savedRange.current = range
      } else {
        element.appendChild(chip)
      }
      emit()
    },
    [emit],
  )

  return (
    <div
      ref={ref}
      className={`token-input ${multiline ? 'multiline' : ''}`}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      data-placeholder={readOnly ? '' : (placeholder ?? '')}
      onInput={emit}
      onFocus={() => setActive(insert)}
      onKeyUp={saveSelection}
      onMouseUp={saveSelection}
      onBlur={saveSelection}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !multiline) event.preventDefault()
      }}
      onPaste={(event) => {
        event.preventDefault()
        document.execCommand('insertText', false, event.clipboardData.getData('text/plain'))
      }}
      onClick={(event) => {
        const target = event.target as HTMLElement
        if (!readOnly && target.dataset.remove) {
          target.parentElement?.remove()
          emit()
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(REF_MIME)) event.preventDefault()
      }}
      onDrop={(event) => {
        const tokenRef = event.dataTransfer.getData(REF_MIME)
        if (readOnly || !tokenRef) return
        event.preventDefault()
        const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
        const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY)
        if (range && ref.current?.contains(range.startContainer)) savedRange.current = range
        insert(tokenRef)
        setActive(insert)
      }}
    />
  )
}
