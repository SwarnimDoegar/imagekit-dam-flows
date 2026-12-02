import { Ban, ChevronRight, CircleCheck, CircleDashed, CircleX, Clock, History, Loader, Plug, Plus, RotateCcw, Search, Send, StepForward, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api, ApiError } from '../api'
import { DataView } from '../components/DataView'
import { childLists, OAUTH_RESULT_MESSAGE, triggerSummary, triggerTitle, type OAuthResultMessage } from '@dsl'
import { FlowCanvas, type StepState, type StepStates } from '../components/FlowCanvas'
import { FieldForm } from '../components/fields/FieldForm'
import { ConfirmDialog, Dialog } from '../components/Modal'
import { ReadOnlyRun } from '../components/ReadOnly'
import { RichHelp } from '../components/RichHelp'
import { StepEditor } from '../components/StepEditor'
import { TriggerEditor } from '../components/TriggerEditor'
import { Glyph, pieceTone, TriggerGlyph } from '../icons'
import { findPath, getStep, pathId, type StepPath } from '../tree'
import type { SampleData } from '../variables'
import type { CatalogPiece, Connection, Flow, FlowVersion, RerunMode, Run, RunCurrent, RunStatus, RunStepRecord, RunSummary, RunWaitReason, Step } from '../types'

const STATUS_LABELS: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelling: 'Cancelling',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
  detached: 'Not waited for',
}

const STATUS_ICONS: Record<string, ReactNode> = {
  queued: <Clock />,
  running: <Loader className="spin" />,
  succeeded: <CircleCheck />,
  failed: <CircleX />,
  cancelling: <Loader className="spin" />,
  cancelled: <Ban />,
  skipped: <CircleDashed />,
  detached: <Send />,
}

const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelling', 'cancelled', 'skipped']
const RUN_OPEN: RunStatus[] = ['queued', 'running', 'cancelling']
const RUN_CANCELLABLE: RunStatus[] = ['queued', 'running']
const RUN_RERUNNABLE: RunStatus[] = ['succeeded', 'failed', 'cancelled']
const RUN_RESUMABLE: RunStatus[] = ['failed', 'cancelled']

function Status({ status }: { status: string }) {
  return (
    <span className={`status status-${status}`}>
      {STATUS_ICONS[status]}
      {STATUS_LABELS[status] ?? status}
    </span>
  )
}

function ConfirmButton({ label, confirm, icon, disabled, onConfirm }: { label: string; confirm: string; icon?: ReactNode; disabled?: boolean; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false)
  return (
    <button
      className={`ghost danger-text ${armed ? 'is-armed' : ''}`}
      disabled={disabled}
      onBlur={() => setArmed(false)}
      onClick={(event) => {
        event.stopPropagation()
        if (!armed) {
          setArmed(true)
          return
        }
        setArmed(false)
        onConfirm()
      }}
    >
      {icon}
      {armed ? confirm : label}
    </button>
  )
}

const formatTime = (value?: string) => (value ? new Date(value).toLocaleString() : '')

const formatShort = (value?: string) =>
  value ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : ''

const formatMs = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`)

const shortId = (id: string) => `#${id.slice(-6)}`

function timeAgo(value?: string): string {
  if (!value) return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1000))
  if (seconds < 60) return 'just now'
  const units: [number, string][] = [
    [60, 'minute'],
    [3600, 'hour'],
    [86_400, 'day'],
    [2_592_000, 'month'],
    [31_536_000, 'year'],
  ]
  let chosen = units[0]
  for (const unit of units) if (seconds >= unit[0]) chosen = unit
  const count = Math.floor(seconds / chosen[0])
  return `${count} ${chosen[1]}${count === 1 ? '' : 's'} ago`
}

function duration(run: RunSummary): string {
  return run.finishedAt ? formatMs(Date.parse(run.finishedAt) - Date.parse(run.createdAt)) : ''
}

function groupByItem(steps: RunStepRecord[]): [number, RunStepRecord[]][] {
  const groups = new Map<number, RunStepRecord[]>()
  for (const step of steps) {
    const group = groups.get(step.itemIndex)
    if (group) group.push(step)
    else groups.set(step.itemIndex, [step])
  }
  return Array.from(groups.entries()).sort(([left], [right]) => left - right)
}

const recordStep = (name: string) => name.replace(/^.*\]\./, '')

function DataBlock({ title, subtitle, value }: { title: string; subtitle?: string; value: unknown }) {
  return (
    <div className="run-step">
      <div className="run-step-head">
        <strong>{title}</strong>
        {subtitle ? <span className="muted">{subtitle}</span> : null}
      </div>
      <div className="run-output">
        <DataView value={value} />
      </div>
    </div>
  )
}

function StepRecordView({ step, label, detailed }: { step: RunStepRecord; label?: string; detailed?: boolean }) {
  return (
    <div className="run-step">
      <div className="run-step-head">
        <Status status={step.status} />
        <strong>{label ?? step.name}</strong>
        {step.attempts && (detailed || step.attempts > 1) ? (
          <span className="muted small">
            {step.attempts} attempt{step.attempts === 1 ? '' : 's'}
          </span>
        ) : null}
        {step.httpStatus ? <span className="muted small">HTTP {step.httpStatus}</span> : null}
      </div>
      {step.error ? (
        <div className="banner error">{step.error}</div>
      ) : step.status === 'detached' ? (
        <div className="muted">Started without waiting for its result.</div>
      ) : (
        <div className="run-output">
          <DataView value={step.output} />
        </div>
      )}
      {step.httpHeaders ? (
        <details className="run-headers">
          <summary>Response headers</summary>
          <DataView value={step.httpHeaders} />
        </details>
      ) : null}
    </div>
  )
}

const READ_ONLY_SAMPLE: SampleData = { item: undefined, trigger: undefined, steps: {} }

const ignore = () => undefined

function recordLabel(record: RunStepRecord, stepName: string): string {
  const prefix = record.name.slice(0, Math.max(0, record.name.length - stepName.length - 1))
  const passes = Array.from(prefix.matchAll(/([A-Za-z0-9_]+)\[(\d+)\]/g), ([, loop, index]) => `${loop} pass ${Number(index) + 1}`)
  return [`Item ${record.itemIndex + 1}`, ...passes].join(' · ')
}

function loopItemOf(run: Run, record: RunStepRecord): unknown {
  const match = record.name.match(/^(.*?)([A-Za-z0-9_]+)\[(\d+)\]\.[A-Za-z0-9_]+$/)
  if (!match) return undefined
  const list = run.steps.find((candidate) => candidate.name === `${match[1]}${match[2]}#list` && candidate.itemIndex === record.itemIndex)
  const items = (list?.output as { items?: unknown[] } | undefined)?.items
  return Array.isArray(items) ? items[Number(match[3])] : undefined
}

const NO_RECORDS: Partial<Record<StepState, string>> = {
  run: 'This step is running now. Its data appears here when it finishes.',
  wait: 'This step is waiting now. Its data appears here when it finishes.',
  ok: 'This step ran but keeps no data of its own.',
}

type RunStepViewProps = { run: Run; flow: Flow; version: FlowVersion | null; versionError: string | null; path: StepPath; state?: StepState; catalog: CatalogPiece[]; flows: Flow[]; connections: Connection[]; onClose: () => void }

function RunStepView({ run, flow, version, versionError, path, state, catalog, flows, connections, onClose }: RunStepViewProps) {
  const current = getStep(flow.steps, path)
  const versioned: Flow = version ? { ...flow, name: version.name, version: version.version, trigger: version.trigger, steps: version.steps, webhookUrl: version.webhookUrl } : flow
  const versionPath = path.length === 0 ? path : current ? findPath(versioned.steps, current.name) : null
  const shown = versionPath ? versioned : flow
  const shownPath = versionPath ?? path
  const notice = versionError
    ? `The settings of version ${run.flowVersion} could not be loaded (${versionError}), so these are the settings of version ${flow.version}.`
    : !version && run.flowVersion !== flow.version
      ? `Version ${run.flowVersion}, which this run used, is no longer stored, so these are the settings of version ${flow.version}.`
      : version && !versionPath
        ? `This step is not in version ${run.flowVersion}, which this run used, so these are its current settings.`
        : undefined
  const label = `Read only, run ${shortId(run._id)}, version ${run.flowVersion}`
  if (path.length === 0) {
    const output = (
      <div className="modal-col output-col">
        <div className="col-title">Run data</div>
        <div className="muted col-help">What started this run and the items it began with.</div>
        <DataBlock title="Trigger" subtitle={triggerTitle(run.source)} value={run.trigger} />
        {run.items.map((item, index) => (
          <DataBlock key={index} title={run.items.length > 1 ? `Item ${index + 1}` : 'Item'} value={item.json} />
        ))}
      </div>
    )
    return (
      <ReadOnlyRun.Provider value={{ label, notice, input: null, output }}>
        <TriggerEditor flow={shown} sample={READ_ONLY_SAMPLE} test={{ inputs: {}, files: [] }} onFlow={ignore} onTest={ignore} onClose={onClose} />
      </ReadOnlyRun.Provider>
    )
  }
  if (!current) return null
  const records = run.steps.filter((record) => recordStep(record.name) === current.name)
  const missing = <div className="muted">{(state && NO_RECORDS[state]) ?? 'This step did not run.'}</div>
  const input = (
    <div className="modal-col input-col">
      <div className="col-title">Input</div>
      <div className="muted col-help">What this step received in this run, per item.</div>
      {records.length === 0
        ? missing
        : records.map((record) => {
            const item = run.items[record.itemIndex]?.json
            const loopItem = loopItemOf(run, record)
            return (
              <div className="run-step" key={`${record.name}-${record.itemIndex}`}>
                <div className="run-step-head">
                  <strong>{recordLabel(record, current.name)}</strong>
                </div>
                {item !== undefined ? (
                  <div className="run-output">
                    <DataView value={item} />
                  </div>
                ) : (
                  <div className="muted small">
                    This item is not among the {run.items.length} item{run.items.length === 1 ? '' : 's'} kept with the run.
                  </div>
                )}
                {loopItem !== undefined ? (
                  <>
                    <div className="muted small">Loop item</div>
                    <div className="run-output">
                      <DataView value={loopItem} />
                    </div>
                  </>
                ) : null}
                {record.input !== undefined ? (
                  <>
                    <div className="muted small">Settings with the data filled in</div>
                    <div className="run-output">
                      <DataView value={record.input} />
                    </div>
                  </>
                ) : null}
              </div>
            )
          })}
    </div>
  )
  const output = (
    <div className="modal-col output-col">
      <div className="col-title">Output</div>
      <div className="muted col-help">What this step produced, per item.</div>
      {records.length === 0 ? missing : records.map((record) => <StepRecordView key={`${record.name}-${record.itemIndex}`} step={record} label={recordLabel(record, current.name)} detailed />)}
    </div>
  )
  return (
    <ReadOnlyRun.Provider value={{ label, notice, input, output }}>
      <StepEditor
        key={pathId(shownPath)}
        flow={shown}
        path={shownPath}
        sample={READ_ONLY_SAMPLE}
        catalog={catalog}
        flows={flows}
        connections={connections}
        onFlow={ignore}
        onClose={onClose}
        onDelete={ignore}
        onTarget={ignore}
        onTested={ignore}
      />
    </ReadOnlyRun.Provider>
  )
}

export function DeactivateFlowDialog({ name, afterSave, onConfirm, onCancel }: { name: string; afterSave?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog title="Deactivate flow" confirmLabel="Deactivate" onConfirm={onConfirm} onCancel={onCancel}>
      {afterSave ? 'Once you save, ' : null}
      <strong>{name}</strong> will no longer start new runs. Runs already in progress are not cancelled and finish as usual. Queued runs that have not started yet are skipped.
    </ConfirmDialog>
  )
}

export function FlowsPage({ onNavigate }: { onNavigate: (hash: string) => void }) {
  const [flows, setFlows] = useState<Flow[] | null>(null)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<'updated' | 'name'>('updated')
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const [problem, setProblem] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<{ action: 'delete' | 'deactivate'; flow: Flow } | null>(null)
  const load = () => void api<Flow[]>('GET', '/v1/flows').then(setFlows, (error: Error) => setProblem(error.message))
  useEffect(load, [])
  const markBusy = (id: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const toggle = async (flow: Flow) => {
    const id = flow._id ?? ''
    markBusy(id, true)
    setProblem(null)
    try {
      const saved = await api<Flow>('PUT', `/v1/flows/${flow._id}`, { enabled: !flow.enabled, expectedVersion: flow.version })
      setFlows((current) => (current ?? []).map((candidate) => (candidate._id === saved._id ? saved : candidate)))
    } catch (error) {
      setProblem((error as Error).message)
      load()
    } finally {
      markBusy(id, false)
    }
  }
  const remove = async (flow: Flow) => {
    setProblem(null)
    try {
      await api('DELETE', `/v1/flows/${flow._id}`)
    } catch (error) {
      setProblem((error as Error).message)
    }
    load()
  }
  const search = query.trim().toLowerCase()
  const shown = (flows ?? [])
    .filter((flow) => !search || flow.name.toLowerCase().includes(search) || triggerTitle(flow.trigger.type).toLowerCase().includes(search))
    .sort((left, right) => (sort === 'name' ? left.name.localeCompare(right.name) : Date.parse(right.updatedAt ?? '') - Date.parse(left.updatedAt ?? '')))
  const active = (flows ?? []).filter((flow) => flow.enabled).length
  return (
    <div className="pad">
      {problem ? <div className="banner error">{problem}</div> : null}
      <div className="filters">
        <label className="search-box">
          <Search />
          <input placeholder="Search flows" aria-label="Search flows" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <span className="spacer" />
        <select className="compact-select" aria-label="Sort flows" value={sort} onChange={(event) => setSort(event.target.value as 'updated' | 'name')}>
          <option value="updated">Sort by last updated</option>
          <option value="name">Sort by name</option>
        </select>
      </div>
      {shown.map((flow) => (
        <div
          key={flow._id}
          className="wcard is-link"
          onClick={() => onNavigate(`#/flows/${flow._id}`)}
        >
          <TriggerGlyph type={flow.trigger.type} />
          <div className="wcard-main">
            <a className="wcard-name" href={`#/flows/${flow._id}`} onClick={(event) => event.stopPropagation()}>
              {flow.name}
            </a>
            <div className="wcard-meta">
              <span>Last updated {timeAgo(flow.updatedAt)}</span>
              <span className="sep" />
              <span>
                {triggerTitle(flow.trigger.type)}: {triggerSummary(flow.trigger)}
              </span>
              <span className="sep" />
              <span>
                {flow.steps.length} step{flow.steps.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>
          <div className="wcard-actions" onClick={(event) => event.stopPropagation()}>
            <a className="icon-btn" href={`#/runs?flowId=${flow._id}`} title="Runs" aria-label={`Runs of ${flow.name}`}>
              <History />
            </a>
            <button className="ghost danger-text" aria-label={`Delete ${flow.name}`} onClick={() => setConfirming({ action: 'delete', flow })}>
              <Trash2 />
              Delete
            </button>
          </div>
          <label className="switch wcard-toggle" onClick={(event) => event.stopPropagation()}>
            <input type="checkbox" aria-label={`${flow.name} is ${flow.enabled ? 'active' : 'inactive'}`} checked={flow.enabled} disabled={busy.has(flow._id ?? '')} onChange={() => (flow.enabled ? setConfirming({ action: 'deactivate', flow }) : void toggle(flow))} />
            <span>{flow.enabled ? 'Active' : 'Inactive'}</span>
          </label>
        </div>
      ))}
      {flows && flows.length === 0 ? <div className="empty">No flows yet. Create one to automate work on your media.</div> : null}
      {flows && flows.length > 0 && shown.length === 0 ? <div className="empty">No flow matches "{query}".</div> : null}
      {flows && flows.length > 0 ? (
        <div className="note">
          {active} of {flows.length} flow{flows.length === 1 ? '' : 's'} active
        </div>
      ) : null}
      {confirming?.action === 'delete' ? (
        <ConfirmDialog
          title="Delete flow"
          confirmLabel="Delete flow"
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null)
            void remove(confirming.flow)
          }}
        >
          <strong>{confirming.flow.name}</strong> and all its saved versions will be deleted permanently. This cannot be undone.
        </ConfirmDialog>
      ) : null}
      {confirming?.action === 'deactivate' ? (
        <DeactivateFlowDialog
          name={confirming.flow.name}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null)
            void toggle(confirming.flow)
          }}
        />
      ) : null}
    </div>
  )
}

export function ConnectionsPage() {
  const [connections, setConnections] = useState<Connection[]>([])
  const [catalog, setCatalog] = useState<CatalogPiece[]>([])
  const [adding, setAdding] = useState(false)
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
        setAdding(false)
        void load()
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  const piece = catalog.find((candidate) => candidate.name === pieceName)
  const form = piece?.auth.find((candidate) => candidate.method === methodId) ?? piece?.auth[0]
  const pieceOf = (pieceId: string) => catalog.find((candidate) => candidate.name === pieceId)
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
      setAdding(false)
      void load()
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const banner = message ? <div className={`banner ${message.kind}`}>{message.text}</div> : null

  return (
    <div className="pad">
      <div className="filters">
        <p className="muted lead">Accounts on other services that your flows use, such as an OpenRouter or Shopify account. Keys are encrypted and never shown again.</p>
        <span className="spacer" />
        <button
          onClick={() => {
            setMessage(null)
            setAdding(true)
          }}
        >
          <Plus />
          Add connection
        </button>
      </div>
      {adding ? null : banner}
      {connections.map((connection) => {
        const service = pieceOf(connection.piece)
        const method = service?.auth.find((candidate) => candidate.method === connection.method)?.label
        return (
          <div key={connection._id} className="wcard">
            <Glyph logo={service?.logoUrl} icon={Plug} tone={pieceTone(service)} />
            <div className="wcard-main">
              <div className="wcard-name">{connection.name}</div>
              <div className="wcard-meta">
                <span>{[service?.displayName ?? connection.piece, method].filter(Boolean).join(' · ')}</span>
                <span className="sep" />
                <span>Connected {formatTime(connection.createdAt)}</span>
              </div>
            </div>
            <div className="wcard-state">
              {connection.status === 'needs_reconnect' ? (
                <>
                  <span className="state-chip is-warn" title={connection.problem}>
                    Connect again
                  </span>
                  {connection.problem ? <span className="muted small">{connection.problem}</span> : null}
                </>
              ) : (
                <span className="state-chip is-ok">Connected</span>
              )}
            </div>
            <div className="wcard-end">
              <ConfirmButton
                label="Disconnect"
                confirm="Click again to disconnect"
                onConfirm={async () => {
                  setMessage(null)
                  try {
                    await api('DELETE', `/v1/connections/${connection._id}`)
                  } catch (error) {
                    setMessage({ kind: 'error', text: (error as Error).message })
                  }
                  void load()
                }}
              />
            </div>
          </div>
        )
      })}
      {connections.length === 0 ? <div className="empty">No accounts connected yet.</div> : null}
      {adding ? (
        <Dialog
          title="Add connection"
          onClose={() => setAdding(false)}
          footer={
            <>
              <button className="ghost" onClick={() => setAdding(false)}>
                Cancel
              </button>
              {form?.kind === 'signIn' ? (
                <button className="primary" disabled={!name || !form.available} onClick={() => void startSignIn()}>
                  Connect with {piece?.displayName}
                </button>
              ) : (
                <button className="primary" disabled={!piece || !name || busy} onClick={() => void create()}>
                  {busy ? 'Connecting…' : 'Connect'}
                </button>
              )}
            </>
          }
        >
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
          {banner}
        </Dialog>
      ) : null}
    </div>
  )
}

export function RunsPage() {
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [filter, setFilter] = useState<'all' | RunStatus>('all')
  useEffect(() => {
    const load = () => void api<RunSummary[]>('GET', '/v1/runs').then(setRuns)
    load()
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [])
  const shown = runs.filter((run) => filter === 'all' || run.status === filter)
  return (
    <div className="pad">
      <div className="filters">
        <select className="compact-select" aria-label="Status" value={filter} onChange={(event) => setFilter(event.target.value as 'all' | RunStatus)}>
          <option value="all">All statuses</option>
          {RUN_STATUSES.map((status) => (
            <option key={status} value={status}>
              {STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Flow</th>
            <th>Status</th>
            <th>Started</th>
            <th>Run time</th>
            <th>Run ID</th>
            <th>Started by</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((run) => (
            <tr key={run._id} className="clickable" onClick={() => (window.location.hash = `#/runs/${run._id}`)}>
              <td>
                <a className="row-link" href={`#/runs/${run._id}`} onClick={(event) => event.stopPropagation()}>
                  {run.flowName}
                </a>
              </td>
              <td>
                <Status status={run.status} />
                {run.error ? (
                  <div className="error-cell" title={run.error}>
                    {run.error}
                  </div>
                ) : null}
              </td>
              <td className="muted small num">{formatShort(run.createdAt)}</td>
              <td className="num">{duration(run)}</td>
              <td className="num">{shortId(run._id)}</td>
              <td className="muted small">{triggerTitle(run.source)}</td>
            </tr>
          ))}
          {shown.length === 0 ? (
            <tr>
              <td colSpan={6} className="empty">
                {runs.length === 0 ? 'No runs yet.' : 'No run has this status.'}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}

const WAIT_REASONS: Record<RunWaitReason, string> = { timer: 'timer', 'rate-limit': 'rate limit', 'called-flow': 'called flow', polling: 'polling for completion' }

function formatClock(value: string): string {
  const date = new Date(value)
  const sameDay = date.toDateString() === new Date().toDateString()
  return date.toLocaleString(undefined, sameDay ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function liveLabel(current: RunCurrent): string {
  if (current.state === 'running') return 'Running'
  const reason = (current.reason && WAIT_REASONS[current.reason]) || 'paused'
  return `Waiting: ${reason}${current.until ? ` until ${formatClock(current.until)}` : ''}`
}

function runStates(run: Run, flow: Flow): StepStates {
  const states: StepStates = { trigger: { state: run.status === 'queued' ? 'run' : 'ok', items: run.itemCount } }
  for (const record of run.steps) {
    const name = recordStep(record.name)
    const current = states[name]
    const failed = record.status === 'failed'
    states[name] = { state: current?.state === 'bad' || failed ? 'bad' : 'ok', items: (current?.items ?? 0) + (failed ? 0 : 1) }
  }
  const open = RUN_OPEN.includes(run.status)
  if (open && run.current) {
    const name = recordStep(run.current.step)
    states[name] = { state: run.current.state === 'waiting' ? 'wait' : 'run', items: states[name]?.items ?? 0, label: liveLabel(run.current) }
  }
  const mark = (steps: Step[]): boolean => {
    let laterRan = false
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]
      const childRan = childLists(step).map(mark).some(Boolean)
      const ran: boolean = Boolean(states[step.name]) || childRan || laterRan
      if (!states[step.name] && (ran || !open)) states[step.name] = { state: ran ? 'ok' : 'skip', items: 0 }
      laterRan = laterRan || ran
    }
    return laterRan
  }
  mark(flow.steps)
  return states
}

type RunDetailProps = { runId: string; flow?: Flow; flowsLoaded: boolean; catalog: CatalogPiece[]; flows: Flow[]; connections: Connection[]; onRun: (run: Run) => void }

function RunDetail({ runId, flow, flowsLoaded, catalog, flows, connections, onRun }: RunDetailProps) {
  const [run, setRun] = useState<Run | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selected, setSelected] = useState<StepPath | null>(null)
  const [viewing, setViewing] = useState<StepPath | null>(null)
  const [version, setVersion] = useState<FlowVersion | null | undefined>(undefined)
  const [versionError, setVersionError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      let result: Run
      try {
        result = await api<Run>('GET', `/v1/runs/${runId}`)
      } catch (error) {
        if (!stopped) {
          setLoadError((error as Error).message)
          timer = setTimeout(() => void load(), 3000)
        }
        return
      }
      if (!stopped) {
        setLoadError(null)
        setRun(result)
        onRun(result)
      }
      if (!stopped && RUN_OPEN.includes(result.status)) {
        timer = setTimeout(() => void load(), 1000)
      }
    }
    void load()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [runId])
  const runFlowId = run?.flowId
  const runFlowVersion = run?.flowVersion
  useEffect(() => {
    if (!runFlowId) return
    if (!runFlowVersion) {
      setVersion(null)
      return
    }
    let stopped = false
    api<FlowVersion>('GET', `/v1/flows/${runFlowId}/versions/${runFlowVersion}`).then(
      (loaded) => !stopped && setVersion(loaded),
      (error: Error) => {
        if (stopped) return
        setVersion(null)
        setVersionError(error instanceof ApiError && error.status === 404 ? null : error.message)
      },
    )
    return () => {
      stopped = true
    }
  }, [runFlowId, runFlowVersion])
  const states = useMemo(() => (run && flow ? runStates(run, flow) : undefined), [run, flow])
  if (!run) {
    return loadError ? <div className="banner error">Could not load this run: {loadError}</div> : <div className="empty">Loading…</div>
  }

  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    try {
      await action()
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const cancel = () =>
    act(async () => {
      await api('POST', `/v1/runs/${run._id}/cancel`)
      setRun((current) => (current ? { ...current, status: 'cancelling' } : current))
    })
  const rerun = (from: RerunMode) =>
    act(async () => {
      const result = await api<{ runId: string }>('POST', `/v1/runs/${run._id}/rerun`, { from })
      window.location.hash = `#/runs/${result.runId}`
    })
  const focus = selected && flow ? (selected.length === 0 ? 'trigger' : getStep(flow.steps, selected)?.name) : undefined
  const records = focus && focus !== 'trigger' ? run.steps.filter((step) => recordStep(step.name) === focus) : run.steps
  const groups = groupByItem(records)
  const hasMultipleItems = groupByItem(run.steps).some(([index]) => index > 0) || run.itemCount > 1
  const items = `${run.itemCount} item${run.itemCount === 1 ? '' : 's'}`

  return (
    <>
      <div className="exh">
        <div className="exh-main">
          <div className="exh-title">
            <b>{formatShort(run.createdAt)}</b>
            <span className="muted">{shortId(run._id)}</span>
          </div>
          <div className="exh-meta">
            <Status status={run.status} />
            <span className="muted">
              · v{run.flowVersion} · {items} · {triggerTitle(run.source)}
              {run.startedBy ? ` by ${run.startedBy}` : ''} · active time {formatMs(run.activeMs)}
              {duration(run) ? ` · took ${duration(run)}` : ''}
            </span>
          </div>
        </div>
        <span className="spacer" />
        {RUN_CANCELLABLE.includes(run.status) ? <ConfirmButton label="Cancel run" confirm="Click again to cancel" icon={<Ban />} disabled={busy} onConfirm={() => void cancel()} /> : null}
        {RUN_RERUNNABLE.includes(run.status) ? (
          <button disabled={busy} onClick={() => void rerun('start')}>
            <RotateCcw />
            Rerun from start
          </button>
        ) : null}
        {RUN_RESUMABLE.includes(run.status) && run.stoppedAt ? (
          <button className="primary" disabled={busy} onClick={() => void rerun('failed')}>
            <StepForward />
            Rerun from failed step
          </button>
        ) : null}
      </div>
      {problem ? <div className="banner error">{problem}</div> : null}
      {loadError ? <div className="banner error">Could not refresh this run: {loadError}</div> : null}
      {run.error ? <div className="banner error">{run.error}</div> : null}
      {flow && run.flowVersion !== flow.version ? (
        <div className="banner">
          This run used version {run.flowVersion}. The canvas shows the current version {flow.version}, so steps added or removed since then look different.
        </div>
      ) : null}
      <div className="run-body">
        {flow ? (
          <FlowCanvas
            flow={flow}
            catalog={catalog}
            flows={flows}
            selected={selected}
            onSelect={(path) => {
              setSelected(path)
              setViewing(path)
            }}
            onOpen={(path) => {
              setSelected(path)
              setViewing(path)
            }}
            states={states}
            hint="Click a node to open what it did in this run"
          />
        ) : (
          <div className="cv cv-missing">{flowsLoaded ? 'The flow behind this run no longer exists. Its data is on the right.' : 'Loading the flow…'}</div>
        )}
        <aside className="run-data" aria-label="Run data">
          <div className="run-data-head">
            <h3>{focus ? (focus === 'trigger' ? 'Trigger' : focus) : 'Run data'}</h3>
            <span className="spacer" />
            {focus ? (
              <button className="ghost" onClick={() => setSelected(null)}>
                Show all steps
              </button>
            ) : null}
          </div>
          <div className="run-data-body">
            {focus ? null : (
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
                  <dt>Active time</dt>
                  <dd>{formatMs(run.activeMs)}</dd>
                </div>
                <div>
                  <dt>Items at start</dt>
                  <dd>{run.itemCount}</dd>
                </div>
                <div>
                  <dt>Batches</dt>
                  <dd>{run.batches}</dd>
                </div>
                <div>
                  <dt>Queue</dt>
                  <dd>{run.queue}</dd>
                </div>
                <div>
                  <dt>Flow version</dt>
                  <dd>{run.flowVersion}</dd>
                </div>
                {run.stoppedAt ? (
                  <div>
                    <dt>Stopped at</dt>
                    <dd>{run.stoppedAt}</dd>
                  </div>
                ) : null}
                {run.rerunOf ? (
                  <div>
                    <dt>Rerun of</dt>
                    <dd>
                      <a href={`#/runs/${run.rerunOf}`}>an earlier run</a>
                      {run.rerunMode === 'failed' ? ', from its failed step' : ', from the start'}
                    </dd>
                  </div>
                ) : null}
                {run.parentRunId ? (
                  <div>
                    <dt>Called by</dt>
                    <dd>
                      <a href={`#/runs/${run.parentRunId}`}>another run</a>
                    </dd>
                  </div>
                ) : null}
              </dl>
            )}
            {!focus || focus === 'trigger' ? <DataBlock title="Trigger" subtitle={triggerTitle(run.source)} value={run.trigger} /> : null}
            {focus === 'trigger' ? (
              run.items.map((item, index) => <DataBlock key={index} title={run.items.length > 1 ? `Item ${index + 1}` : 'Item'} value={item.json} />)
            ) : hasMultipleItems ? (
              groups.map(([index, steps], position) => (
                <details key={index} className="run-item" open={position === 0}>
                  <summary>
                    <ChevronRight className="run-item-chevron" />
                    <span>Item {index + 1}</span>
                    {steps.some((step) => step.status === 'failed') ? <Status status="failed" /> : null}
                    <span className="muted small">
                      {steps.length} step{steps.length === 1 ? '' : 's'}
                    </span>
                  </summary>
                  <div className="run-item-body">
                    {!focus && run.items[index] ? <DataBlock title="Item" value={run.items[index].json} /> : null}
                    {steps.map((step, stepIndex) => (
                      <StepRecordView key={`${step.name}-${stepIndex}`} step={step} />
                    ))}
                  </div>
                </details>
              ))
            ) : (
              <>
                {!focus && run.items[0] ? <DataBlock title="Item" value={run.items[0].json} /> : null}
                {records.map((step, index) => (
                  <StepRecordView key={`${step.name}-${index}`} step={step} />
                ))}
              </>
            )}
            {focus !== 'trigger' && records.length === 0 ? (
              <div className="muted">{!focus ? 'No steps finished yet.' : states?.[focus]?.state === 'ok' ? 'This step ran but keeps no output of its own.' : 'This step did not run.'}</div>
            ) : null}
          </div>
        </aside>
        {viewing && flow && version !== undefined ? (
          <RunStepView
            run={run}
            flow={flow}
            version={version}
            versionError={versionError}
            path={viewing}
            state={states?.[viewing.length === 0 ? 'trigger' : (getStep(flow.steps, viewing)?.name ?? '')]?.state}
            catalog={catalog}
            flows={flows}
            connections={connections}
            onClose={() => setViewing(null)}
          />
        ) : null}
      </div>
    </>
  )
}

export function FlowRuns({ flowId: routeFlowId, runId }: { flowId?: string; runId?: string }) {
  const [flowId, setFlowId] = useState(routeFlowId)
  const [runs, setRuns] = useState<RunSummary[] | null>(null)
  const [flows, setFlows] = useState<Flow[]>([])
  const [catalog, setCatalog] = useState<CatalogPiece[]>([])
  const [connections, setConnections] = useState<Connection[]>([])
  const [filter, setFilter] = useState<'all' | RunStatus>('all')
  const [flowsLoaded, setFlowsLoaded] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    if (routeFlowId) setFlowId(routeFlowId)
  }, [routeFlowId])
  useEffect(() => {
    const fail = (what: string) => (error: Error) => setProblem(`Could not load ${what}: ${error.message}`)
    void api<CatalogPiece[]>('GET', '/v1/pieces').then(setCatalog, fail('the step catalog'))
    void api<Connection[]>('GET', '/v1/connections').then(setConnections, fail('the connected accounts'))
    void api<Flow[]>('GET', '/v1/flows').then((loaded) => {
      setFlows(loaded)
      setFlowsLoaded(true)
    }, fail('the flow'))
  }, [])
  useEffect(() => {
    if (!flowId) return
    let stopped = false
    setRuns(null)
    setFilter('all')
    const load = () =>
      void api<RunSummary[]>('GET', `/v1/runs?flowId=${flowId}`).then(
        (loaded) => {
          if (stopped) return
          setRuns(loaded)
          setProblem(null)
        },
        (error: Error) => {
          if (stopped) return
          setRuns((current) => current ?? [])
          setProblem(`Could not load runs: ${error.message}`)
        },
      )
    load()
    const timer = setInterval(load, 3000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [flowId])
  const flow = flows.find((candidate) => candidate._id === flowId)
  const shown = (runs ?? []).filter((run) => filter === 'all' || run.status === filter)
  const selectedId = runId ?? shown[0]?._id
  const name = flow?.name ?? runs?.[0]?.flowName ?? ''

  return (
    <div className="editor">
      <div className="ehead">
        <div className="crumb">
          <a href="#/flows">Flows</a>
          <ChevronRight />
          <b className="crumb-name">{name}</b>
        </div>
        <nav className="seg" aria-label="Flow views">
          {flowId ? <a href={`#/flows/${flowId}`}>Editor</a> : <span className="is-disabled">Editor</span>}
          <a className="is-on" href={flowId ? `#/runs?flowId=${flowId}` : '#/runs'} aria-current="page">
            Runs
          </a>
        </nav>
        <div className="eright">
          <a className="button-link" href="#/runs">
            All runs
          </a>
        </div>
      </div>
      <div className="runs-split">
        <aside className="runs-list" aria-label="Runs">
          <div className="runs-list-head">
            <b>Runs</b>
            <span className="spacer" />
            <select className="compact-select" aria-label="Status" value={filter} onChange={(event) => setFilter(event.target.value as 'all' | RunStatus)}>
              <option value="all">All</option>
              {RUN_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </div>
          <div className="runs-list-body">
            {shown.map((run) => (
              <a key={run._id} className={`run-row ${run._id === selectedId ? 'is-on' : ''}`} href={`#/runs/${run._id}`} aria-current={run._id === selectedId ? 'true' : undefined}>
                <span className={`run-bar bar-${run.status}`} />
                <span className="run-row-main">
                  <span className="run-row-time">{formatShort(run.createdAt)}</span>
                  <span className={`run-row-status text-${run.status}`}>
                    {STATUS_LABELS[run.status] ?? run.status}
                    {duration(run) ? <span className="muted"> in {duration(run)}</span> : null}
                    {run.rerunOf ? <span className="muted"> · rerun</span> : null}
                  </span>
                </span>
                <span className="muted small num">{shortId(run._id)}</span>
              </a>
            ))}
            {runs && shown.length === 0 ? <div className="empty">{runs.length === 0 ? 'No runs yet.' : 'No run has this status.'}</div> : null}
          </div>
          <div className="runs-list-foot muted small">Newest runs first. Refreshes every few seconds.</div>
        </aside>
        <section className="runs-detail">
          {problem ? <div className="banner error">{problem}</div> : null}
          {selectedId ? (
            <RunDetail key={selectedId} runId={selectedId} flow={flow} flowsLoaded={flowsLoaded} catalog={catalog} flows={flows} connections={connections} onRun={(run) => run.flowId !== flowId && setFlowId(run.flowId)} />
          ) : runs ? (
            <div className="empty">{runs.length === 0 ? 'No runs yet. Run the flow from the editor to see it here.' : 'No run has this status.'}</div>
          ) : (
            <div className="empty">Loading…</div>
          )}
        </section>
      </div>
    </div>
  )
}
