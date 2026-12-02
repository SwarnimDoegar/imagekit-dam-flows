import { createContext, useContext, type ReactNode } from 'react'

export type ReadOnlyView = { label: string; notice?: string; input: ReactNode; output: ReactNode }

export const ReadOnlyRun = createContext<ReadOnlyView | null>(null)

export function SettingsColumn({ children }: { children: ReactNode }) {
  const readOnly = useContext(ReadOnlyRun)
  return (
    <div className="modal-col settings-col">
      {readOnly ? (
        <fieldset className="settings-fields" disabled>
          {readOnly.notice ? <div className="banner">{readOnly.notice}</div> : null}
          {children}
        </fieldset>
      ) : (
        children
      )}
    </div>
  )
}

export function OutputColumn({ children }: { children?: ReactNode }) {
  const readOnly = useContext(ReadOnlyRun)
  if (readOnly) return <>{readOnly.output}</>
  return children ? <div className="modal-col output-col">{children}</div> : null
}
