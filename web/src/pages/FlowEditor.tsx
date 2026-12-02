import { ArrowLeft, Boxes, ChevronRight, Code, FileText, FlaskConical, Folder, Globe, Image, LayoutGrid, Mail, MessageSquare, Package, Search, ShoppingCart, Sparkles, Workflow, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { definitionFor, hasChildren, PALETTE_STEPS } from '@dsl'
import type { StepKind } from '@dsl'
import { api, ApiError } from '../api'
import { FlowCanvas } from '../components/FlowCanvas'
import { StepEditor } from '../components/StepEditor'
import { TriggerEditor } from '../components/TriggerEditor'
import { Glyph, pieceTone, STEP_ICONS, type Tone } from '../icons'
import { afterTarget, beforeTarget, canMove, describeTarget, duplicateAt, getStep, insertAt, InsertTarget, moveAt, pathId, removeAt, StepPath, uniqueName } from '../tree'
import { defaultTrigger, runPayloadFor, samplePayload, sampleTriggerContext, type TestSetup } from '../triggers'
import type { CatalogPiece, Connection, Flow, PieceStep, Run, RunSummary, Step } from '../types'
import type { SampleData } from '../variables'
import { DeactivateFlowDialog } from './Pages'

function stepsFromRun(run: Run): Record<string, unknown> {
  const steps: Record<string, unknown> = {}
  for (const step of run.steps) {
    if (step.status !== 'succeeded') continue
    const loopFirst = step.name.match(/\[0\]\.([A-Za-z0-9_]+)$/)
    if (loopFirst) steps[loopFirst[1]] ??= step.output
    else if (!step.name.includes('[')) steps[step.name] ??= step.output
  }
  return steps
}

type MenuItem = { label: string; hint?: string; onClick: () => void; disabled?: boolean; danger?: boolean; confirm?: string } | 'divider'

function Popover({ x, y, className, onClose, children }: { x: number; y: number; className: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ x, y })
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPosition({ x: Math.max(8, Math.min(x, window.innerWidth - box.width - 8)), y: Math.max(8, Math.min(y, window.innerHeight - box.height - 8)) })
  }, [x, y])
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as globalThis.Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])
  return (
    <div ref={ref} className={className} role="menu" style={{ left: position.x, top: position.y }} onContextMenu={(event) => event.preventDefault()}>
      {children}
    </div>
  )
}

function NodeMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const [armed, setArmed] = useState<string | null>(null)
  return (
    <Popover x={x} y={y} className="node-menu" onClose={onClose}>
      {items.map((item, index) =>
        item === 'divider' ? (
          <div key={index} className="node-menu-divider" />
        ) : (
          <button
            key={item.label}
            role="menuitem"
            className={`node-menu-item ${item.danger ? 'is-danger' : ''} ${armed === item.label ? 'is-armed' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              if (item.confirm && armed !== item.label) {
                setArmed(item.label)
                return
              }
              item.onClick()
              onClose()
            }}
          >
            <span>{armed === item.label && item.confirm ? item.confirm : item.label}</span>
            {item.hint ? <span className="node-menu-hint">{item.hint}</span> : null}
          </button>
        ),
      )}
    </Popover>
  )
}

type NewStep = Omit<Step, 'name'> & { name?: string }

const LOGIC_STEPS: { kind: StepKind; label: string; description: string; baseName: string; make: () => NewStep }[] = PALETTE_STEPS.map((definition) => ({
  kind: definition.kind,
  label: definition.palette!.label,
  description: definition.description,
  baseName: definition.baseName,
  make: () => definition.palette!.create() as NewStep,
}))

const SECTION_ORDER = ['ImageKit', 'Product information', 'AI', 'Text and data', 'Images and files', 'Web requests', 'Commerce', 'Marketing and websites', 'Files and storage', 'Productivity', 'Messaging', 'Developer tools', 'Other']

const SECTION_ICONS: Record<string, { icon: typeof Image; tone: Tone }> = {
  ImageKit: { icon: Image, tone: 'imagekit' },
  'Product information': { icon: Package, tone: 'app' },
  AI: { icon: Sparkles, tone: 'ai' },
  'Text and data': { icon: FileText, tone: 'app' },
  'Images and files': { icon: Image, tone: 'app' },
  'Web requests': { icon: Globe, tone: 'app' },
  Commerce: { icon: ShoppingCart, tone: 'app' },
  'Marketing and websites': { icon: Mail, tone: 'app' },
  'Files and storage': { icon: Folder, tone: 'app' },
  Productivity: { icon: LayoutGrid, tone: 'app' },
  Messaging: { icon: MessageSquare, tone: 'app' },
  'Developer tools': { icon: Code, tone: 'app' },
}

const FLOW_SECTION = 'Flow'

type PaletteAction = CatalogPiece['actions'][number]

type PickerLevel = { kind: 'root' } | { kind: 'section'; title: string } | { kind: 'piece'; section: string; piece: string }

function PickRow({ glyph, title, description, badge, more, onClick }: { glyph: ReactNode; title: string; description?: string; badge?: ReactNode; more?: boolean; onClick: () => void }) {
  return (
    <button className="prow" onClick={onClick} title={description}>
      {glyph}
      <span className="prow-text">
        <span className="prow-title">
          {title}
          {badge}
        </span>
        {description ? <span className="prow-desc">{description}</span> : null}
      </span>
      {more ? <ChevronRight className="prow-more" /> : null}
    </button>
  )
}

const listNames = (names: string[]) => (names.length > 4 ? `${names.slice(0, 4).join(', ')} and more` : names.join(', '))

function NodePicker({ catalog, where, onAdd, onClose }: { catalog: CatalogPiece[]; where: string; onAdd: (step: NewStep, baseName: string) => void; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState<PickerLevel>({ kind: 'root' })
  const search = query.trim().toLowerCase()
  const sections = SECTION_ORDER.map((title) => ({ title, pieces: catalog.filter((piece) => (piece.section ?? 'Other') === title) }))
    .concat(Array.from(new Set(catalog.map((piece) => piece.section ?? 'Other').filter((title) => !SECTION_ORDER.includes(title)))).map((title) => ({ title, pieces: catalog.filter((piece) => piece.section === title) })))
    .filter((section) => section.pieces.length > 0)
  const pieceGlyph = (piece: CatalogPiece) => <Glyph logo={piece.logoUrl} icon={Package} tone={pieceTone(piece)} />
  const sectionGlyph = (title: string) => <Glyph icon={SECTION_ICONS[title]?.icon ?? Boxes} tone={SECTION_ICONS[title]?.tone ?? 'app'} />
  const addAction = (piece: CatalogPiece, action: PaletteAction) => onAdd({ kind: 'piece', piece: piece.name, action: action.name, input: {} } as Omit<PieceStep, 'name'>, action.name)
  const unverified = (action: PaletteAction) => (action.unverified ? <span className="badge badge-muted" title="Allowed before its contract test has run. Customers use their own account.">not yet verified</span> : null)
  const actionRow = (piece: CatalogPiece, action: PaletteAction, title = action.displayName) => (
    <PickRow key={`${piece.name}/${action.name}`} glyph={pieceGlyph(piece)} title={title} description={action.description} badge={unverified(action)} onClick={() => addAction(piece, action)} />
  )
  const logicRow = (logic: (typeof LOGIC_STEPS)[number]) => <PickRow key={logic.label} glyph={<Glyph icon={STEP_ICONS[logic.kind]} tone="flow" />} title={logic.label} description={logic.description} onClick={() => onAdd(logic.make(), logic.baseName)} />
  const open = (next: PickerLevel) => {
    setLevel(next)
    setQuery('')
  }
  const openSection = (title: string) => {
    const section = sections.find((candidate) => candidate.title === title)
    open(section && section.pieces.length === 1 ? { kind: 'piece', section: title, piece: section.pieces[0].name } : { kind: 'section', title })
  }

  let heading = 'What happens next?'
  let back: PickerLevel | null = null
  let body: ReactNode
  if (search) {
    const logic = LOGIC_STEPS.filter((candidate) => candidate.label.toLowerCase().includes(search))
    const actions = catalog.flatMap((piece) =>
      piece.actions.filter((action) => `${piece.displayName} ${action.displayName}`.toLowerCase().includes(search)).map((action) => ({ piece, action })),
    )
    body =
      logic.length + actions.length === 0 ? (
        <div className="picker-empty">Nothing matches "{query}".</div>
      ) : (
        <>
          {logic.map(logicRow)}
          {actions.slice(0, 60).map(({ piece, action }) => actionRow(piece, action, `${piece.displayName}: ${action.displayName}`))}
        </>
      )
  } else if (level.kind === 'root') {
    const rows = sections.map((section) => (
      <PickRow
        key={section.title}
        glyph={sectionGlyph(section.title)}
        title={section.title}
        description={section.pieces.length === 1 ? section.pieces[0].description || listNames(section.pieces[0].actions.map((action) => action.displayName)) : listNames(section.pieces.map((piece) => piece.displayName))}
        more
        onClick={() => openSection(section.title)}
      />
    ))
    rows.splice(
      Math.min(1, rows.length),
      0,
      <PickRow key={FLOW_SECTION} glyph={<Glyph icon={Workflow} tone="flow" />} title={FLOW_SECTION} description={listNames(LOGIC_STEPS.map((logic) => logic.label))} more onClick={() => open({ kind: 'section', title: FLOW_SECTION })} />,
    )
    body = rows
  } else if (level.kind === 'section' && level.title === FLOW_SECTION) {
    heading = FLOW_SECTION
    back = { kind: 'root' }
    body = LOGIC_STEPS.map(logicRow)
  } else if (level.kind === 'section') {
    const section = sections.find((candidate) => candidate.title === level.title)
    heading = level.title
    back = { kind: 'root' }
    body = (section?.pieces ?? []).map((piece) => (
      <PickRow
        key={piece.name}
        glyph={pieceGlyph(piece)}
        title={piece.displayName}
        description={piece.description || `${piece.actions.length} action${piece.actions.length === 1 ? '' : 's'}`}
        badge={piece.auth.length ? <span className="badge">needs account</span> : null}
        more
        onClick={() => open({ kind: 'piece', section: level.title, piece: piece.name })}
      />
    ))
  } else {
    const piece = catalog.find((candidate) => candidate.name === level.piece)
    const section = sections.find((candidate) => candidate.title === level.section)
    heading = piece?.displayName ?? level.piece
    back = section && section.pieces.length > 1 ? { kind: 'section', title: level.section } : { kind: 'root' }
    body = piece ? piece.actions.map((action) => actionRow(piece, action)) : null
  }

  return (
    <aside className="picker" aria-label="Add a step">
      <div className="picker-head">
        {back ? (
          <button className="icon-btn" title="Back" aria-label="Back" onClick={() => back && open(back)}>
            <ArrowLeft />
          </button>
        ) : null}
        <div className="picker-title">
          <h2>{heading}</h2>
          <span className="muted small">Adds a step {where}</span>
        </div>
        <button className="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
          <X />
        </button>
      </div>
      <label className="picker-search">
        <Search />
        <input placeholder="Search steps" aria-label="Search steps" autoFocus value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="picker-body">{body}</div>
    </aside>
  )
}

export function FlowEditor({ flowId, onNavigate }: { flowId: string; onNavigate: (hash: string) => void }) {
  const [flow, setFlow] = useState<Flow | null>(null)
  const [catalog, setCatalog] = useState<CatalogPiece[]>([])
  const [connections, setConnections] = useState<Connection[]>([])
  const [selected, setSelected] = useState<StepPath | null>(null)
  const [editing, setEditing] = useState<StepPath | null>(null)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [test, setTest] = useState<TestSetup>({ inputs: {}, files: [] })
  const [flows, setFlows] = useState<Flow[]>([])
  const [lastRun, setLastRun] = useState<Run | null>(null)
  const [tested, setTested] = useState<Record<string, unknown>>({})
  const [dirty, setDirty] = useState(false)
  const [menu, setMenu] = useState<{ path: StepPath; x: number; y: number } | null>(null)
  const [adding, setAdding] = useState<InsertTarget | null>(null)
  const [confirmingOff, setConfirmingOff] = useState(false)
  const revision = useRef(0)

  useEffect(() => {
    void api<CatalogPiece[]>('GET', '/v1/pieces').then(setCatalog)
    void api<Connection[]>('GET', '/v1/connections').then(setConnections)
    void api<Flow[]>('GET', '/v1/flows').then(setFlows)
    if (flowId === 'new') {
      setFlow({ name: 'Untitled flow', enabled: true, trigger: defaultTrigger('manual'), steps: [] })
      setEditing([])
      return
    }
    void api<Flow>('GET', `/v1/flows/${flowId}`).then(setFlow)
    void api<RunSummary[]>('GET', `/v1/runs?flowId=${flowId}&limit=10`).then(async (runs) => {
      const latest = runs.find((run) => run.status === 'succeeded') ?? runs.find((run) => run.status === 'failed' || run.status === 'cancelled')
      if (!latest) return
      const run = await api<Run>('GET', `/v1/runs/${latest._id}`)
      setLastRun(run)
      const inputs = run.trigger?.inputs
      const firstItem = run.items[0]
      if ((run.source === 'manual' || run.source === 'flow.called') && inputs) setTest((current) => ({ ...current, inputs }))
      if (run.source === 'webhook' && firstItem) setTest((current) => ({ ...current, payload: firstItem.json }))
    })
  }, [flowId])

  useEffect(() => {
    if (!adding) return
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setAdding(null)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [adding])

  const sample: SampleData = useMemo(() => {
    if (!flow) return { item: undefined, trigger: undefined, steps: {} }
    const formDriven = definitionFor(flow.trigger).testData === 'form'
    const fromLastRun = !formDriven && test.files.length === 0 && lastRun?.source === flow.trigger.type && lastRun.items.length > 0 ? lastRun : undefined
    return {
      item: fromLastRun ? fromLastRun.items[0].json : samplePayload(flow.trigger, test),
      trigger: fromLastRun ? fromLastRun.trigger : sampleTriggerContext(flow.trigger, test),
      steps: { ...(lastRun ? stepsFromRun(lastRun) : {}), ...tested },
    }
  }, [flow, test, lastRun, tested])

  if (!flow) {
    return <div className="pad muted">Loading…</div>
  }

  const changeFlow = (next: Flow) => {
    revision.current += 1
    setFlow(next)
    setDirty(true)
  }

  const select = (path: StepPath) => {
    setSelected(path)
  }

  const open = (path: StepPath) => {
    select(path)
    setEditing(path)
  }

  const add = (partial: NewStep, baseName: string, at: InsertTarget) => {
    const step = { ...partial, name: uniqueName(flow.steps, baseName) } as Step
    const inserted = insertAt(flow.steps, at, step)
    setAdding(null)
    changeFlow({ ...flow, steps: inserted.steps })
    setSelected(inserted.path)
    setEditing(inserted.path)
  }

  const remove = (path: StepPath) => {
    const step = getStep(flow.steps, path)
    const layout = { ...(flow.layout ?? {}) }
    if (step) delete layout[step.name]
    changeFlow({ ...flow, layout, steps: removeAt(flow.steps, path) })
    setEditing(null)
    setSelected(null)
    setAdding(null)
  }

  const duplicate = (path: StepPath) => {
    const result = duplicateAt(flow.steps, path)
    if (!result) return
    const layout = { ...(flow.layout ?? {}) }
    for (const [from, to] of Object.entries(result.renames)) {
      if (layout[from]) layout[to] = { x: layout[from].x + 260, y: layout[from].y }
    }
    changeFlow({ ...flow, layout, steps: result.steps })
    select(result.path)
  }

  const move = (path: StepPath, delta: number) => {
    const result = moveAt(flow.steps, path, delta)
    if (!result) return
    changeFlow({ ...flow, steps: result.steps })
    select(result.path)
    if (editing && pathId(editing) === pathId(path)) setEditing(result.path)
  }

  const menuItems = (path: StepPath): MenuItem[] => {
    if (path.length === 0) {
      return [
        { label: 'Edit trigger', hint: 'Double-click', onClick: () => open(path) },
        { label: 'Add a step after the trigger', onClick: () => setAdding(afterTarget(path)) },
      ]
    }
    const step = getStep(flow.steps, path)
    return [
      { label: 'Edit', hint: 'Double-click', onClick: () => open(path) },
      { label: 'Duplicate', onClick: () => duplicate(path) },
      { label: 'Add a step before this', onClick: () => setAdding(beforeTarget(path)) },
      { label: 'Add a step after this', onClick: () => setAdding(afterTarget(path)) },
      'divider',
      { label: 'Move up', onClick: () => move(path, -1), disabled: !canMove(flow.steps, path, -1) },
      { label: 'Move down', onClick: () => move(path, 1), disabled: !canMove(flow.steps, path, 1) },
      'divider',
      {
        label: step && hasChildren(step) ? 'Delete with the steps inside' : 'Delete',
        confirm: 'Click again to delete',
        danger: true,
        onClick: () => remove(path),
      },
    ]
  }

  const save = async (): Promise<Flow | null> => {
    const submitted = revision.current
    try {
      const body = { name: flow.name, enabled: flow.enabled, trigger: flow.trigger, steps: flow.steps, layout: flow.layout ?? {}, expectedVersion: flow.version }
      const saved = flow._id ? await api<Flow>('PUT', `/v1/flows/${flow._id}`, body) : await api<Flow>('POST', '/v1/flows', body)
      if (revision.current === submitted) {
        setFlow(saved)
        setDirty(false)
      } else {
        setFlow((current) => (current ? { ...current, _id: saved._id, version: saved.version, webhookUrl: saved.webhookUrl, nextRuns: saved.nextRuns } : saved))
      }
      setMessage({ kind: 'ok', text: `Saved version ${saved.version}` })
      if (!flow._id && saved._id) {
        onNavigate(`#/flows/${saved._id}`)
      }
      return saved
    } catch (error) {
      const conflict = error instanceof ApiError && error.status === 409
      setMessage({ kind: 'error', text: conflict ? `${(error as Error).message} Your changes are still here; copy anything you need before reloading.` : (error as Error).message })
      return null
    }
  }

  const run = async () => {
    const saved = dirty || !flow._id ? await save() : flow
    if (!saved?._id) {
      return
    }
    try {
      const body = saved.trigger.type === 'manual' ? runPayloadFor(saved.trigger, test) : { payload: sample.item }
      const result = await api<{ runId: string; runIds: string[] }>('POST', `/v1/flows/${saved._id}/run`, body)
      onNavigate(result.runIds.length > 1 ? `#/runs?flowId=${saved._id}` : `#/runs/${result.runId}`)
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    }
  }

  const editingStep = editing && editing.length > 0 ? getStep(flow.steps, editing) : undefined
  const trigger = definitionFor(flow.trigger)

  return (
    <div className="editor">
      <div className="ehead">
        <div className="crumb">
          <a href="#/flows">Flows</a>
          <ChevronRight />
          <input className="flow-name" aria-label="Flow name" value={flow.name} onChange={(event) => changeFlow({ ...flow, name: event.target.value })} />
        </div>
        <nav className="seg" aria-label="Flow views">
          <a className="is-on" href={`#/flows/${flowId}`} aria-current="page">
            Editor
          </a>
          {flow._id ? (
            <a href={`#/runs?flowId=${flow._id}`}>Runs</a>
          ) : (
            <span className="is-disabled" title="Save the flow to see its runs">
              Runs
            </span>
          )}
        </nav>
        <div className="eright">
          <label className="switch">
            <span>{flow.enabled ? 'Active' : 'Inactive'}</span>
            <input type="checkbox" checked={flow.enabled} onChange={(event) => (event.target.checked ? changeFlow({ ...flow, enabled: true }) : setConfirmingOff(true))} />
          </label>
          <button className={dirty || !flow._id ? 'primary' : ''} disabled={!dirty && Boolean(flow._id)} onClick={() => void save()}>
            {dirty || !flow._id ? 'Save' : 'Saved'}
          </button>
          <span className="muted small" title={dirty ? 'Unsaved changes' : undefined}>
            {flow.version ? `v${flow.version}` : 'Not saved'}
          </span>
        </div>
      </div>
      {message ? <div className={`banner ${message.kind}`}>{message.text}</div> : null}
      <div className="editor-body">
        <FlowCanvas
          flow={flow}
          catalog={catalog}
          flows={flows}
          selected={selected}
          onSelect={setSelected}
          onOpen={open}
          onMenu={(path, x, y) => (setAdding(null), setMenu({ path, x, y }))}
          onAddAt={(at) => (setMenu(null), setAdding(at))}
          onCloseMenu={() => (setMenu(null), setAdding(null))}
          onCloseContextMenu={() => setMenu(null)}
          onMove={(key, position) => {
            setFlow((current) => (current ? { ...current, layout: { ...(current.layout ?? {}), [key]: position } } : current))
            setDirty(true)
          }}
          onArrange={() => changeFlow({ ...flow, layout: {} })}
          onDuplicate={duplicate}
          onDelete={remove}
          hint={adding ? undefined : flow.steps.length === 0 ? 'Click + next to the trigger to add your first step' : 'Double-click a node to open it · right-click for more'}
        >
          <button className="primary run-button" title={trigger.runHint} onClick={() => void run()}>
            <FlaskConical />
            {trigger.runLabel}
          </button>
        </FlowCanvas>
        {adding ? <NodePicker key={JSON.stringify(adding)} catalog={catalog} where={describeTarget(flow.steps, adding)} onAdd={(partial, baseName) => add(partial, baseName, adding)} onClose={() => setAdding(null)} /> : null}
        {menu ? <NodeMenu key={`${pathId(menu.path)}-${menu.x}-${menu.y}`} x={menu.x} y={menu.y} items={menuItems(menu.path)} onClose={() => setMenu(null)} /> : null}
        {editing && editing.length === 0 ? (
          <TriggerEditor flow={flow} sample={sample} test={test} onFlow={changeFlow} onTest={setTest} onClose={() => setEditing(null)} />
        ) : null}
        {editing && editingStep ? (
          <StepEditor
            key={pathId(editing)}
            flow={flow}
            path={editing}
            sample={sample}
            catalog={catalog}
            flows={flows}
            connections={connections}
            onFlow={changeFlow}
            onClose={() => setEditing(null)}
            onDelete={() => remove(editing)}
            onTarget={(next) => setAdding(next)}
            onTested={(name, output) => setTested((current) => ({ ...current, [name]: output }))}
          />
        ) : null}
      </div>
      {confirmingOff ? (
        <DeactivateFlowDialog
          name={flow.name}
          afterSave
          onCancel={() => setConfirmingOff(false)}
          onConfirm={() => {
            setConfirmingOff(false)
            changeFlow({ ...flow, enabled: false })
          }}
        />
      ) : null}
    </div>
  )
}
