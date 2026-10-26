import { useEffect, useState } from 'react'
import { api } from '../api'
import { DataView } from '../components/DataView'
import { OAUTH_RESULT_MESSAGE, triggerSummary, triggerTitle, type OAuthResultMessage } from '@dsl'
import { FieldForm } from '../components/fields/FieldForm'
import { RichHelp } from '../components/RichHelp'
import type { CatalogPiece, Connection, Flow, Run, RunSummary } from '../types'

const STATUS_LABELS: Record<string, string> = { queued: 'Queued', running: 'Running', succeeded: 'Succeeded', failed: 'Failed' }

function Status({ status }: { status: string }) {
  return <span className={`status status-${status}`}>{STATUS_LABELS[status] ?? status}</span>
}

function ConfirmButton({ label, confirm, onConfirm }: { label: string; confirm: string; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false)
  return (
    <button
      className={`ghost danger-text ${armed ? 'is-armed' : ''}`}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (!armed) {
          setArmed(true)
          return
        }
        setArmed(false)
        onConfirm()
      }}
    >
      {armed ? confirm : label}
    </button>
  )
}

const formatTime = (value?: string) => (value ? new Date(value).toLocaleString() : '')

function duration(run: RunSummary): string {
  if (!run.finishedAt) return ''
  const ms = Date.parse(run.finishedAt) - Date.parse(run.createdAt)
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`
}

export function FlowsPage({ onNavigate }: { onNavigate: (hash: string) => void }) {
  const [flows, setFlows] = useState<Flow[] | null>(null)
  const load = () => void api<Flow[]>('GET', '/v1/flows').then(setFlows)
  useEffect(load, [])
  return (
    <div className="page">
      <div className="page-head">
        <h2>Flows</h2>
        <span className="spacer" />
        <button className="primary" onClick={() => onNavigate('#/flows/new')}>
          Create flow
        </button>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Starts when</th>
            <th>Steps</th>
            <th>Status</th>
            <th>Last edited</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(flows ?? []).map((flow) => (
            <tr key={flow._id}>
              <td>
                <a href={`#/flows/${flow._id}`}>{flow.name}</a>
              </td>
              <td>
                <div>{triggerTitle(flow.trigger.type)}</div>
                <div className="muted small">{triggerSummary(flow.trigger)}</div>
              </td>
              <td>{flow.steps.length}</td>
              <td>
                <span className={`pill ${flow.enabled ? 'pill-on' : 'pill-off'}`}>{flow.enabled ? 'On' : 'Off'}</span>
              </td>
              <td className="muted small">{formatTime(flow.updatedAt)}</td>
              <td className="actions">
                <a href={`#/runs?flowId=${flow._id}`}>Run history</a>
                <ConfirmButton
                  label="Delete"
                  confirm="Click again to delete"
                  onConfirm={async () => {
                    await api('DELETE', `/v1/flows/${flow._id}`)
                    load()
                  }}
                />
              </td>
            </tr>
          ))}
          {flows && flows.length === 0 ? (
            <tr>
              <td colSpan={6} className="empty">
                No flows yet. Create one to automate work on your media.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}

export function ConnectionsPage() {
  const [connections, setConnections] = useState<Connection[]>([])
  const [catalog, setCatalog] = useState<CatalogPiece[]>([])
  const [name, setName] = useState('')
  const [pieceName, setPieceName] = useState('')
  const [methodId, setMethodId] = useState('')
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const load = () =>
    api<Connection[]>('GET', '/v1/connections').then(setConnections, (error: Error) => setMessage({ kind: 'error', text: `Could not load accounts: ${error.message}` }))
  useEffect(() => {
    void load()
    api<CatalogPiece[]>('GET', '/v1/pieces').then(
      (pieces) => setCatalog(pieces.filter((piece) => piece.auth.length > 0)),
      (error: Error) => setMessage({ kind: 'error', text: `Could not load services: ${error.message}` }),
    )
    const onMessage = (event: MessageEvent) => {
      const data = event.data as Partial<OAuthResultMessage> | undefined
      if (data?.type !== OAUTH_RESULT_MESSAGE) return
      setMessage({ kind: data.ok ? 'ok' : 'error', text: data.message ?? '' })
      if (data.ok) {
        setName('')
        setValues({})
        void load()
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  const piece = catalog.find((candidate) => candidate.name === pieceName)
  const form = piece?.auth.find((candidate) => candidate.method === methodId) ?? piece?.auth[0]
  const pieceLabel = (pieceId: string) => catalog.find((candidate) => candidate.name === pieceId)?.displayName ?? pieceId
  const reset = () => {
    setName('')
    setValues({})
  }

  const startSignIn = async () => {
    const popup = window.open('', 'dam-flows-oauth', 'width=520,height=700')
    try {
      const { authorizeUrl } = await api<{ authorizeUrl: string }>('POST', '/v1/oauth/start', { piece: pieceName, name, props: values })
      if (popup) popup.location.href = authorizeUrl
      else window.location.href = authorizeUrl
      setMessage({ kind: 'ok', text: `Finish signing in to ${piece?.displayName} in the window that opened.` })
    } catch (error) {
      popup?.close()
      setMessage({ kind: 'error', text: (error as Error).message })
    }
  }

  const create = async () => {
    setBusy(true)
    try {
      await api('POST', '/v1/connections', { name, piece: pieceName, method: form?.method, values })
      setMessage({ kind: 'ok', text: `"${name}" is connected. Its details are stored encrypted.` })
      reset()
      void load()
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <h2>Connected accounts</h2>
      </div>
      <p className="muted">Accounts on other services that your flows use, such as an OpenRouter or Shopify account. Keys are encrypted and never shown again.</p>
      <div className="card">
        <h3>Connect an account</h3>
        <div className="row">
          <label className="field">
            <span className="field-label">Service</span>
            <select
              value={pieceName}
              onChange={(event) => {
                setPieceName(event.target.value)
                setMethodId('')
                setValues({})
              }}
            >
              <option value="">Choose a service…</option>
              {catalog.map((candidate) => (
                <option key={candidate.name} value={candidate.name}>
                  {candidate.displayName}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Name it</span>
            <input placeholder="For example Marketing OpenRouter" value={name} onChange={(event) => setName(event.target.value)} />
          </label>
        </div>
        {piece && piece.auth.length > 1 ? (
          <label className="field">
            <span className="field-label">Sign in with</span>
            <select
              value={form?.method ?? ''}
              onChange={(event) => {
                setMethodId(event.target.value)
                setValues({})
              }}
            >
              {piece.auth.map((candidate) => (
                <option key={candidate.method} value={candidate.method}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {form?.description && form.kind === 'form' ? <RichHelp text={form.description} /> : null}
        {form ? <FieldForm fields={form.fields} value={values} onChange={setValues} /> : null}
        {form && !form.available ? <div className="notice">{form.unavailableReason}</div> : null}
        <div className="row">
          {form?.kind === 'signIn' ? (
            <button className="primary" disabled={!name || !form.available} onClick={() => void startSignIn()}>
              Connect with {piece?.displayName}
            </button>
          ) : (
            <button className="primary" disabled={!piece || !name || busy} onClick={() => void create()}>
              {busy ? 'Connecting…' : 'Connect'}
            </button>
          )}
        </div>
        {message ? <div className={`banner ${message.kind}`}>{message.text}</div> : null}
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Service</th>
            <th>Status</th>
            <th>Connected</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {connections.map((connection) => (
            <tr key={connection._id}>
              <td>{connection.name}</td>
              <td>{pieceLabel(connection.piece)}</td>
              <td>{connection.status === 'needs_reconnect' ? <span className="status status-failed" title={connection.problem}>Connect again</span> : <span className="status status-succeeded">Connected</span>}</td>
              <td className="muted small">{formatTime(connection.createdAt)}</td>
              <td className="actions">
                <ConfirmButton
                  label="Disconnect"
                  confirm="Click again to disconnect"
                  onConfirm={async () => {
                    await api('DELETE', `/v1/connections/${connection._id}`)
                    void load()
                  }}
                />
              </td>
            </tr>
          ))}
          {connections.length === 0 ? (
            <tr>
              <td colSpan={5} className="empty">
                No accounts connected yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}

export function RunsPage({ flowId }: { flowId?: string }) {
  const [runs, setRuns] = useState<RunSummary[]>([])
  useEffect(() => {
    const load = () => void api<RunSummary[]>('GET', `/v1/runs${flowId ? `?flowId=${flowId}` : ''}`).then(setRuns)
    load()
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [flowId])
  return (
    <div className="page">
      <div className="page-head">
        <h2>{flowId && runs[0] ? `Run history: ${runs[0].flowName}` : 'Run history'}</h2>
        <span className="spacer" />
        {flowId ? <a href="#/runs">Show all flows</a> : null}
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Started</th>
            <th>Flow</th>
            <th>Started by</th>
            <th>Status</th>
            <th>Took</th>
            <th>Problem</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run._id} className="clickable" onClick={() => (window.location.hash = `#/runs/${run._id}`)}>
              <td>
                <a href={`#/runs/${run._id}`}>{formatTime(run.createdAt)}</a>
              </td>
              <td>{run.flowName}</td>
              <td>{triggerTitle(run.source)}</td>
              <td>
                <Status status={run.status} />
              </td>
              <td className="muted small">{duration(run)}</td>
              <td className="error-cell">{run.error}</td>
            </tr>
          ))}
          {runs.length === 0 ? (
            <tr>
              <td colSpan={6} className="empty">
                No runs yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}

export function RunDetail({ runId }: { runId: string }) {
  const [run, setRun] = useState<Run | null>(null)
  useEffect(() => {
    let stopped = false
    const load = async () => {
      const result = await api<Run>('GET', `/v1/runs/${runId}`)
      if (!stopped) {
        setRun(result)
      }
      if (!stopped && (result.status === 'queued' || result.status === 'running')) {
        setTimeout(() => void load(), 1000)
      }
    }
    void load()
    return () => {
      stopped = true
    }
  }, [runId])
  if (!run) {
    return <div className="page muted">Loading…</div>
  }
  return (
    <div className="page">
      <div className="page-head">
        <a href={`#/runs?flowId=${run.flowId}`}>← Run history</a>
      </div>
      <div className="page-head">
        <h2>{run.flowName}</h2>
        <Status status={run.status} />
        <span className="spacer" />
        <a className="button-link" href={`#/flows/${run.flowId}`}>
          Open flow
        </a>
      </div>
      <dl className="run-meta">
        <div>
          <dt>Started by</dt>
          <dd>
            {triggerTitle(run.source)}
            {run.startedBy ? ` (${run.startedBy})` : ''}
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{formatTime(run.createdAt)}</dd>
        </div>
        <div>
          <dt>Took</dt>
          <dd>{duration(run) || '…'}</dd>
        </div>
        <div>
          <dt>Flow version</dt>
          <dd>{run.flowVersion}</dd>
        </div>
        {run.parentRunId ? (
          <div>
            <dt>Called by</dt>
            <dd>
              <a href={`#/runs/${run.parentRunId}`}>another run</a>
            </dd>
          </div>
        ) : null}
      </dl>
      {run.error ? <div className="banner error">{run.error}</div> : null}
      <div className="run-step">
        <div className="run-step-head">
          <strong>Trigger</strong>
          <span className="muted">{triggerTitle(run.source)}</span>
        </div>
        <div className="run-output">
          <DataView value={run.trigger} />
        </div>
      </div>
      {run.steps.map((step, index) => (
        <div key={`${step.name}-${index}`} className="run-step">
          <div className="run-step-head">
            <Status status={step.status} />
            <strong>{step.name}</strong>
          </div>
          {step.error ? (
            <div className="banner error">{step.error}</div>
          ) : (
            <div className="run-output">
              <DataView value={step.output} />
            </div>
          )}
        </div>
      ))}
      {run.steps.length === 0 ? <div className="muted">No steps finished yet.</div> : null}
    </div>
  )
}
