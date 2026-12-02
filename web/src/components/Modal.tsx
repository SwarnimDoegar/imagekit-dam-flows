import { ArrowLeft, Lock, X } from 'lucide-react'
import { createContext, useContext, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'

import { ReadOnlyRun } from './ReadOnly'

type Props = { title: React.ReactNode; subtitle?: string; icon?: string; glyph?: ReactNode; onClose: () => void; actions?: React.ReactNode; children: React.ReactNode }

export const ModalGlyph = createContext<ReactNode>(null)

export function Modal({ title, subtitle, icon, glyph, onClose, actions, children }: Props) {
  const contextGlyph = useContext(ModalGlyph)
  const readOnly = useContext(ReadOnlyRun)
  const titleId = useId()
  const noteId = useId()
  const backRef = useRef<HTMLButtonElement>(null)
  const [opener] = useState(() => (document.activeElement?.closest('.modal-backdrop') ? null : document.activeElement))
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !(event.target as HTMLElement | null)?.closest?.('.node-menu')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  useEffect(() => {
    const back = backRef.current
    if (back && !back.closest('.modal-backdrop')?.contains(document.activeElement)) back.focus()
    return () => {
      if (!back?.isConnected && opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [opener])
  return (
    <div className="modal-backdrop" role="dialog" aria-labelledby={titleId} aria-describedby={readOnly ? noteId : undefined} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="ndv-top">
        <button ref={backRef} onClick={onClose}>
          <ArrowLeft />
          Back to canvas
        </button>
        <span className="spacer" />
        {readOnly ? (
          <span className="ndv-readonly" id={noteId}>
            <Lock aria-hidden="true" />
            {readOnly.label}
          </span>
        ) : actions ? (
          <div className="ndv-actions">{actions}</div>
        ) : null}
      </div>
      <div className="modal">
        <div className="modal-head">
          {icon ? (
            <span className="glyph glyph-md tone-app has-logo" aria-hidden="true">
              <img src={icon} alt="" />
            </span>
          ) : (
            (glyph ?? contextGlyph)
          )}
          <div className="modal-title">
            <div id={titleId}>{title}</div>
            {subtitle ? <div className="muted">{subtitle}</div> : null}
          </div>
        </div>
        {children}
      </div>
    </div>
  )
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

export function Dialog({ title, role = 'dialog', describedBy, onClose, footer, children }: { title: string; role?: 'dialog' | 'alertdialog'; describedBy?: string; onClose: () => void; footer: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [opener] = useState(() => document.activeElement)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.contains(document.activeElement)) (dialog.querySelector<HTMLElement>('[data-autofocus]') ?? dialog).focus()
    return () => {
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [opener])
  const keepFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }
  return (
    <div className="dialog-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={ref} className="dialog" role={role} aria-modal="true" aria-label={title} aria-describedby={describedBy} tabIndex={-1} onKeyDown={keepFocus}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <span className="spacer" />
          <button className="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
            <X />
          </button>
        </div>
        <div className="dialog-body">{children}</div>
        <div className="dialog-foot">{footer}</div>
      </div>
    </div>
  )
}

export function ConfirmDialog({ title, confirmLabel, onConfirm, onCancel, children }: { title: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void; children: ReactNode }) {
  const messageId = useId()
  return (
    <Dialog
      title={title}
      role="alertdialog"
      describedBy={messageId}
      onClose={onCancel}
      footer={
        <>
          <button className="ghost" data-autofocus onClick={onCancel}>
            Cancel
          </button>
          <button className="danger" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <div id={messageId}>{children}</div>
    </Dialog>
  )
}
