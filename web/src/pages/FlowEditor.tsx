import { Background, Controls, Handle, Node, NodeChange, NodeProps, Position, ReactFlow, ReactFlowProvider, useReactFlow } from '@xyflow/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { definitionFor, definitionOf, hasChildren, PALETTE_STEPS, stepKindLabel, stepTitle, triggerSummary, triggerTitle } from '@dsl'
import type { StepLookups } from '@dsl'
import { api, ApiError } from '../api'
import { StepEditor } from '../components/StepEditor'
import { TriggerEditor } from '../components/TriggerEditor'
import { afterTarget, beforeTarget, canMove, describeTarget, duplicateAt, getStep, insertAt, InsertTarget, layoutFlow, moveAt, pathId, removeAt, StepPath, uniqueName } from '../tree'
import { defaultTrigger, runPayloadFor, samplePayload, type TestSetup } from '../triggers'
import type { CatalogPiece, Connection, Flow, PieceStep, Run, RunSummary, Step, Trigger } from '../types'
import type { SampleData } from '../variables'

function stepsFromRun(run: Run): Record<string, unknown> {
  const steps: Record<string, unknown> = {}
  for (const step of run.steps) {
    if (step.status !== 'succeeded') continue
    const loopFirst = step.name.match(/\[0\]\.([A-Za-z0-9_]+)$/)
    if (loopFirst) steps[loopFirst[1]] ??= step.output
    else if (!step.name.includes('[')) steps[step.name] = step.output
  }
  return steps
}

type NodeData = { path: StepPath; step?: Step; catalog?: CatalogPiece[]; flows?: Flow[]; trigger?: Trigger; selected?: boolean; target?: InsertTarget; anchor?: string }

function TriggerNode({ data }: NodeProps) {
  const { trigger, selected } = data as NodeData
  return (
    <div className={`node node-trigger ${selected ? 'is-selected' : ''}`}>
      <div className="node-kind">Trigger</div>
      <div className="node-title">{trigger ? triggerTitle(trigger.type) : ''}</div>
      {trigger ? <div className="node-sub">{triggerSummary(trigger)}</div> : null}
      <Handle type="source" position={Position.Bottom} />
    </div>
  )
}

function StepNode({ data }: NodeProps) {
  const { step, catalog, flows, selected } = data as NodeData
  if (!step) {
    return null
  }
  const lookups: StepLookups = {
    pieceName: (name) => catalog?.find((candidate) => candidate.name === name)?.displayName,
    actionName: (name, action) => catalog?.find((candidate) => candidate.name === name)?.actions.find((candidate) => candidate.name === action)?.displayName,
    flowName: (flowId) => flows?.find((candidate) => candidate._id === flowId)?.name,
  }
  const kind = stepKindLabel(step, lookups)
  const title = stepTitle(step, lookups)
  return (
    <div className={`node node-${step.kind} ${selected ? 'is-selected' : ''}`}>
      <Handle type="target" position={Position.Top} />
      <div className="node-kind">{kind}</div>
      <div className="node-title">{title}</div>
      <div className="node-sub">{step.name}</div>
      <Handle type="source" position={Position.Bottom} />
      {definitionOf(step).layout === 'repeat' ? (
        <>
          <Handle type="source" id="body" position={Position.Right} style={{ top: '30%' }} />
          <Handle type="target" id="back" position={Position.Right} style={{ top: '75%' }} />
        </>
      ) : null}
    </div>
  )
}

function AddNode() {
  return (
    <div className="add-node" title="Add a step here">
      <Handle type="target" position={Position.Top} />+
    </div>
  )
}

const nodeTypes = { trigger: TriggerNode, step: StepNode, add: AddNode }

const layoutKey = (node: Node) => (node.id === 'trigger' ? 'trigger' : ((node.data as NodeData).step?.name ?? node.id))

type CanvasProps = {
  flow: Flow
  catalog: CatalogPiece[]
  flows: Flow[]
  selected: StepPath | null
  onSelect: (path: StepPath) => void
  onOpen: (path: StepPath) => void
  onMenu: (path: StepPath, x: number, y: number) => void
  onAddAt: (target: InsertTarget) => void
  onCloseMenu: () => void
  onCloseContextMenu: () => void
  onMove: (key: string, position: { x: number; y: number }) => void
}

function Canvas({ flow, catalog, flows, selected, onSelect, onOpen, onMenu, onAddAt, onCloseMenu, onCloseContextMenu, onMove }: CanvasProps) {
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({})
  const { fitView } = useReactFlow()
  const layout = useMemo(() => layoutFlow(flow.steps), [flow.steps])
  const selectedId = selected ? pathId(selected) : null
  const autoArranged = Object.keys(flow.layout ?? {}).length === 0
  const placed = new Map(layout.nodes.filter((node) => node.type !== 'add').map((node) => [node.id, flow.layout?.[layoutKey(node)] ?? node.position]))
  const autoPositions = new Map(layout.nodes.map((node) => [node.id, node.position]))
  const nodes = layout.nodes.map((node) => {
    let position = placed.get(node.id) ?? node.position
    if (node.type === 'add') {
      const anchor = (node.data as NodeData).anchor ?? ''
      const moved = placed.get(anchor)
      const auto = autoPositions.get(anchor)
      if (moved && auto) position = { x: node.position.x + moved.x - auto.x, y: node.position.y + moved.y - auto.y }
    }
    return {
      ...node,
      position,
      measured: measured[node.id] ?? (node.type === 'add' ? { width: 28, height: 28 } : undefined),
      data: { ...node.data, catalog, flows, trigger: flow.trigger, selected: node.id === selectedId },
    }
  })
  const onNodesChange = (changes: NodeChange[]) => {
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) {
        const dimensions = change.dimensions
        setMeasured((current) => ({ ...current, [change.id]: dimensions }))
      }
      if (change.type === 'position' && change.position) {
        const node = nodes.find((candidate) => candidate.id === change.id)
        if (node) {
          onMove(layoutKey(node), change.position)
        }
      }
    }
  }
  useEffect(() => {
    const handle = setTimeout(() => fitView({ padding: 0.2, maxZoom: 1.1 }), 50)
    return () => clearTimeout(handle)
  }, [layout.nodes.length, autoArranged, fitView])
  return (
    <ReactFlow
      nodes={nodes}
      edges={layout.edges}
      nodeTypes={nodeTypes}
      nodesDraggable
      nodesConnectable={false}
      onNodesChange={onNodesChange}
      onNodeClick={(_, node) => {
        if (node.type === 'add') {
          const target = (node.data as NodeData).target
          if (target) onAddAt(target)
          return
        }
        onCloseMenu()
        onSelect((node.data as NodeData).path)
      }}
      onNodeDoubleClick={(_, node) => node.type !== 'add' && onOpen((node.data as NodeData).path)}
      zoomOnDoubleClick={false}
      onNodeContextMenu={(event, node) => {
        event.preventDefault()
        if (node.type === 'add') return
        onSelect((node.data as NodeData).path)
        onMenu((node.data as NodeData).path, event.clientX, event.clientY)
      }}
      onPaneClick={onCloseMenu}
      onPaneContextMenu={(event) => {
        event.preventDefault()
        onCloseMenu()
      }}
      onMoveStart={onCloseContextMenu}
      onNodeDragStart={onCloseContextMenu}
      fitView
      colorMode="light"
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={20} />
      <Controls showInteractive={false} />
    </ReactFlow>
  )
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

const LOGIC_STEPS: { label: string; baseName: string; make: () => NewStep }[] = PALETTE_STEPS.map((definition) => ({
  label: definition.palette!.label,
  baseName: definition.baseName,
  make: () => definition.palette!.create() as NewStep,
}))

const SECTION_ORDER = ['ImageKit', 'Product information', 'AI', 'Text and data', 'Images and files', 'Web requests', 'Commerce', 'Marketing and websites', 'Files and storage', 'Productivity', 'Messaging', 'Developer tools', 'Other']

type PaletteAction = CatalogPiece['actions'][number]

function AccordionRow({ title, count, open, onToggle, logo, badge, level }: { title: string; count: number; open: boolean; onToggle: () => void; logo?: string; badge?: string; level: 'section' | 'item' }) {
  return (
    <button className={`accordion-row accordion-${level} ${open ? 'is-open' : ''}`} aria-expanded={open} onClick={onToggle}>
      <span className="accordion-chevron">{open ? '▾' : '▸'}</span>
      {logo ? <img src={logo} alt="" /> : null}
      <span className="accordion-title">{title}</span>
      {badge ? <span className="badge">{badge}</span> : null}
      <span className="count">{count}</span>
    </button>
  )
}

function Palette({ catalog, onAdd, autoFocus }: { catalog: CatalogPiece[]; onAdd: (step: NewStep, baseName: string) => void; autoFocus?: boolean }) {
  const [query, setQuery] = useState('')
  const [openSections, setOpenSections] = useState<Set<string>>(() => new Set(['ImageKit']))
  const [openItems, setOpenItems] = useState<Set<string>>(() => new Set())
  const searching = query.trim().length > 0
  const match = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase())
  const toggle = (set: Set<string>, key: string, update: (next: Set<string>) => void) => {
    const next = new Set(set)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    update(next)
  }
  const actionRow = (piece: CatalogPiece, action: PaletteAction) => (
    <div
      key={action.name}
      className="palette-action"
      title={action.description}
      onClick={() => onAdd({ kind: 'piece', piece: piece.name, action: action.name, input: {} } as Omit<PieceStep, 'name'>, action.name)}
    >
      {action.displayName}
      {action.unverified ? <span className="badge badge-muted" title="Allowed before its contract test has run. Customers use their own account.">not yet verified</span> : null}
    </div>
  )
  const visibleActions = (piece: CatalogPiece) => piece.actions.filter((action) => !searching || match(action.displayName) || match(piece.displayName))
  const sections = SECTION_ORDER.map((title) => ({ title, pieces: catalog.filter((piece) => (piece.section ?? 'Other') === title) }))
    .concat(Array.from(new Set(catalog.map((piece) => piece.section ?? 'Other').filter((title) => !SECTION_ORDER.includes(title)))).map((title) => ({ title, pieces: catalog.filter((piece) => piece.section === title) })))
    .map((section) => ({ ...section, pieces: section.pieces.filter((piece) => visibleActions(piece).length > 0) }))
    .filter((section) => section.pieces.length > 0)

  return (
    <div className="palette">
      <div className="palette-section-title">Logic</div>
      <div className="palette-controls">
        {LOGIC_STEPS.map((logic) => (
          <button key={logic.label} onClick={() => onAdd(logic.make(), logic.baseName)}>
            {logic.label}
          </button>
        ))}
      </div>
      <div className="palette-section-title">Actions</div>
      <input className="search" placeholder="Search pieces and actions" autoFocus={autoFocus} value={query} onChange={(event) => setQuery(event.target.value)} />
      {sections.length === 0 ? <div className="muted small">Nothing matches "{query}".</div> : null}
      {sections.map((section) => {
        const sectionOpen = searching || openSections.has(section.title)
        const total = section.pieces.reduce((sum, piece) => sum + visibleActions(piece).length, 0)
        return (
          <div key={section.title} className="accordion">
            <AccordionRow level="section" title={section.title} count={total} open={sectionOpen} onToggle={() => !searching && toggle(openSections, section.title, setOpenSections)} />
            {sectionOpen ? (
              <div className="accordion-body">
                {section.pieces.map((piece) => {
                  const actions = visibleActions(piece)
                  const itemOpen = searching || openItems.has(piece.name)
                  return (
                    <div key={piece.name}>
                      <AccordionRow
                        level="item"
                        title={piece.displayName}
                        count={actions.length}
                        open={itemOpen}
                        logo={piece.logoUrl}
                        badge={piece.auth.length ? 'needs account' : undefined}
                        onToggle={() => !searching && toggle(openItems, piece.name, setOpenItems)}
                      />
                      {itemOpen ? actions.map((action) => actionRow(piece, action)) : null}
                    </div>
                  )
                })}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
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
      const latest = runs.find((run) => run.status === 'succeeded') ?? runs.find((run) => run.status === 'failed')
      if (!latest) return
      const run = await api<Run>('GET', `/v1/runs/${latest._id}`)
      setLastRun(run)
      const trigger = (run.trigger ?? {}) as { inputs?: Record<string, unknown>; input?: Record<string, unknown> }
      if (run.source === 'manual' && trigger.inputs) setTest((current) => ({ ...current, inputs: trigger.inputs ?? {} }))
      if (run.source === 'flow.called' && trigger.input) setTest((current) => ({ ...current, inputs: trigger.input ?? {} }))
      if (run.source === 'webhook') setTest((current) => ({ ...current, payload: run.trigger }))
    })
  }, [flowId])

  useEffect(() => {
    if (!adding) return
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setAdding(null)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [adding])

  const sample: SampleData = useMemo(() => {
    if (!flow) return { trigger: undefined, steps: {} }
    const formDriven = definitionFor(flow.trigger).testData === 'form'
    const fromLastRun = !formDriven && test.files.length === 0 && lastRun?.source === flow.trigger.type ? lastRun.trigger : undefined
    const trigger = fromLastRun ?? samplePayload(flow.trigger, test)
    return { trigger, steps: { ...(lastRun ? stepsFromRun(lastRun) : {}), ...tested } }
  }, [flow, test, lastRun, tested])

  if (!flow) {
    return <div className="page muted">Loading…</div>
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
      const body = saved.trigger.type === 'manual' ? runPayloadFor(saved.trigger, test) : { payload: sample.trigger }
      const result = await api<{ runId: string; runIds: string[] }>('POST', `/v1/flows/${saved._id}/run`, body)
      onNavigate(result.runIds.length > 1 ? `#/runs?flowId=${saved._id}` : `#/runs/${result.runId}`)
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    }
  }

  const editingStep = editing && editing.length > 0 ? getStep(flow.steps, editing) : undefined

  return (
    <div className="editor">
      <div className="editor-bar">
        <a className="back-link" href="#/flows">
          ← Flows
        </a>
        <input className="flow-name" value={flow.name} onChange={(event) => changeFlow({ ...flow, name: event.target.value })} />
        <label className="switch">
          <input type="checkbox" checked={flow.enabled} onChange={(event) => changeFlow({ ...flow, enabled: event.target.checked })} />
          <span>{flow.enabled ? 'On' : 'Off'}</span>
        </label>
        <span className="muted">
          {flow.version ? `v${flow.version}` : 'not saved'}
          {dirty ? ' · unsaved changes' : ''}
        </span>
        <span className="spacer" />
        <button className="ghost" title="Discard manual positions and lay the flow out automatically" onClick={() => changeFlow({ ...flow, layout: {} })}>
          Auto-arrange
        </button>
        {flow._id ? (
          <button className="ghost" onClick={() => onNavigate(`#/runs?flowId=${flow._id}`)}>
            Run history
          </button>
        ) : null}
        <button title={definitionFor(flow.trigger).runHint} onClick={() => void run()}>
          {definitionFor(flow.trigger).runLabel}
        </button>
        <button className="primary" onClick={() => void save()}>
          Save
        </button>
      </div>
      {message ? <div className={`banner ${message.kind}`}>{message.text}</div> : null}
      <div className="editor-body">
        <div className="canvas">
          <ReactFlowProvider>
            <Canvas
              flow={flow}
              catalog={catalog}
              flows={flows}
              selected={selected}
              onSelect={select}
              onOpen={open}
              onMenu={(path, x, y) => (setAdding(null), setMenu({ path, x, y }))}
              onAddAt={(at) => (setMenu(null), setAdding(at))}
              onCloseMenu={() => (setMenu(null), setAdding(null))}
              onCloseContextMenu={() => setMenu(null)}
              onMove={(key, position) => {
                setFlow((current) => (current ? { ...current, layout: { ...(current.layout ?? {}), [key]: position } } : current))
                setDirty(true)
              }}
            />
          </ReactFlowProvider>
          <div className="canvas-hint">{flow.steps.length === 0 ? 'Click + under the trigger to add your first step.' : 'Click + to add a step. Double-click a step to edit it. Right-click for more.'}</div>
          {adding ? (
            <aside className="add-panel" aria-label="Add a step">
              <div className="add-panel-head">
                <div>
                  <div className="add-panel-title">Add a step</div>
                  <div className="muted small">{describeTarget(flow.steps, adding)}</div>
                </div>
                <button className="icon-button" title="Close" onClick={() => setAdding(null)}>
                  ×
                </button>
              </div>
              <Palette key={JSON.stringify(adding)} catalog={catalog} autoFocus onAdd={(partial, baseName) => add(partial, baseName, adding)} />
            </aside>
          ) : null}
          {menu ? <NodeMenu key={`${pathId(menu.path)}-${menu.x}-${menu.y}`} x={menu.x} y={menu.y} items={menuItems(menu.path)} onClose={() => setMenu(null)} /> : null}
        </div>
      </div>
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
  )
}
