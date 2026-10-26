import { useEffect } from 'react'

type Props = { title: React.ReactNode; subtitle?: string; icon?: string; onClose: () => void; actions?: React.ReactNode; children: React.ReactNode }

export function Modal({ title, subtitle, icon, onClose, actions, children }: Props) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !(event.target as HTMLElement | null)?.closest?.('.node-menu')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true">
        <div className="modal-head">
          {icon ? <img src={icon} alt="" className="modal-icon" /> : null}
          <div className="modal-title">
            <div>{title}</div>
            {subtitle ? <div className="muted">{subtitle}</div> : null}
          </div>
          <span className="spacer" />
          {actions}
          <button className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}
