import { Background, BackgroundVariant, BaseEdge, EdgeProps, getBezierPath, Handle, MarkerType, Node, NodeChange, NodeProps, Panel, Position, ReactFlow, ReactFlowProvider, useReactFlow, useUpdateNodeInternals } from '@xyflow/react'
import { Check, Copy, Hourglass, LayoutGrid, Loader, Maximize, Plus, Send, SquarePen, Trash2, X, Zap, ZoomIn, ZoomOut } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { stepKindLabel, stepTitle, triggerSummary, triggerTitle } from '@dsl'
import type { StepLookups } from '@dsl'
import { StepGlyph, TriggerGlyph } from '../icons'
import { COLUMN, FlowEdgeData, FlowNodeData, InsertTarget, layoutFlow, pathId, StepPath } from '../tree'
import type { CatalogPiece, Flow } from '../types'

export type StepState = 'ok' | 'bad' | 'skip' | 'run' | 'wait'

export type StepStates = Record<string, { state: StepState; items: number; label?: string }>

type NodeExtras = {
  catalog: CatalogPiece[]
  flows: Flow[]
  flow: Flow
  selected: boolean
  readOnly: boolean
  state?: StepState
  stateLabel?: string
  onOpen?: (path: StepPath) => void
  onDuplicate?: (path: StepPath) => void
  onDelete?: (path: StepPath) => void
}

type NodeData = FlowNodeData & NodeExtras

type EdgeData = FlowEdgeData & { passed?: boolean; items?: number; readOnly?: boolean; onAdd?: (target: InsertTarget) => void }

const stop = (event: React.SyntheticEvent) => event.stopPropagation()

function NodeTools({ data }: { data: NodeData }) {
  const [armed, setArmed] = useState(false)
  const isStep = data.path.length > 0
  return (
    <div className="fnode-tools nodrag nopan" onClick={stop} onDoubleClick={stop} onMouseDown={stop}>
      <button title="Open" aria-label="Open" onClick={() => data.onOpen?.(data.path)}>
        <SquarePen />
      </button>
      {isStep ? (
        <button title="Duplicate" aria-label="Duplicate" onClick={() => data.onDuplicate?.(data.path)}>
          <Copy />
        </button>
      ) : null}
      {isStep ? (
        <button
          className={armed ? 'is-armed' : ''}
          title={armed ? 'Click again to delete' : 'Delete'}
          aria-label={armed ? 'Click again to delete' : 'Delete'}
          onBlur={() => setArmed(false)}
          onClick={() => (armed ? data.onDelete?.(data.path) : setArmed(true))}
        >
          <Trash2 />
        </button>
      ) : null}
    </div>
  )
}

const BADGES: Partial<Record<StepState, ReactNode>> = { ok: <Check />, bad: <X />, run: <Loader className="spin" />, wait: <Hourglass /> }

const STATE_LABELS: Record<StepState, string> = { ok: 'Ran', bad: 'Failed', run: 'Running', wait: 'Waiting', skip: 'Did not run' }

function FlowNode({ id, data, type }: NodeProps) {
  const node = data as NodeData
  const isTrigger = type === 'trigger'
  const step = node.step
  const updateNodeInternals = useUpdateNodeInternals()
  const handleKey = `${node.handles.map((handle) => `${handle.id}:${handle.offset}`).join('|')}${node.loop ? '|back' : ''}`
  useEffect(() => {
    updateNodeInternals(id)
  }, [id, handleKey, updateNodeInternals])
  const lookups: StepLookups = {
    pieceName: (name) => node.catalog.find((candidate) => candidate.name === name)?.displayName,
    actionName: (name, action) => node.catalog.find((candidate) => candidate.name === name)?.actions.find((candidate) => candidate.name === action)?.displayName,
    flowName: (flowId) => node.flows.find((candidate) => candidate._id === flowId)?.name,
  }
  const title = isTrigger ? triggerTitle(node.flow.trigger.type) : step ? stepTitle(step, lookups) : ''
  const kind = step ? stepKindLabel(step, lookups) : ''
  const sub = isTrigger ? triggerSummary(node.flow.trigger) : step ? [kind !== title ? kind : '', step.name].filter(Boolean).join(' · ') : ''
  const classes = ['fnode', isTrigger ? 'is-trigger' : '', node.selected ? 'is-selected' : '', node.state ? `is-${node.state}` : ''].filter(Boolean).join(' ')
  return (
    <div className={classes} title={isTrigger ? 'Trigger' : step?.name} style={{ height: node.height }}>
      {isTrigger ? null : <Handle type="target" id="in" position={Position.Left} isConnectable={false} className="port port-in" />}
      {isTrigger ? <TriggerGlyph type={node.flow.trigger.type} size="lg" /> : step ? <StepGlyph step={step} catalog={node.catalog} size="lg" /> : null}
      {isTrigger ? (
        <span className="fnode-bolt" aria-hidden="true">
          <Zap />
        </span>
      ) : null}
      {step?.kind === 'piece' && step.detached ? (
        <span className="fnode-detached" title="Does not wait for the result">
          <Send />
        </span>
      ) : null}
      {node.state && BADGES[node.state] ? (
        <span className={`fnode-badge badge-${node.state}`} role="img" aria-label={node.stateLabel ?? STATE_LABELS[node.state]} title={node.stateLabel ?? STATE_LABELS[node.state]}>
          {BADGES[node.state]}
        </span>
      ) : null}
      {node.state === 'wait' && node.stateLabel ? (
        <span className="fnode-live" aria-hidden="true">
          {node.stateLabel}
        </span>
      ) : null}
      {node.handles.map((handle) => (
        <Handle key={handle.id} type="source" id={handle.id} position={Position.Right} isConnectable={false} className="port" style={{ top: `${handle.offset}%` }} />
      ))}
      {node.loop ? <Handle type="target" id="back" position={Position.Left} isConnectable={false} className="port port-back" style={{ top: '82%' }} /> : null}
      <div className="fnode-label">
        <b>{title}</b>
        {sub ? <span>{sub}</span> : null}
      </div>
      {node.selected && !node.readOnly ? <NodeTools data={node} /> : null}
    </div>
  )
}

function AddNode({ data }: NodeProps) {
  const stub = data as NodeData & { onAddAt?: (target: InsertTarget) => void }
  return (
    <div
      className="fstub"
      title="Add a step here"
      role="button"
      tabIndex={0}
      aria-label="Add a step here"
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        if (stub.target) stub.onAddAt?.(stub.target)
      }}
    >
      <Handle type="target" id="in" position={Position.Left} isConnectable={false} className="port port-hidden" />
      <Plus />
      <Handle type="source" id="out" position={Position.Right} isConnectable={false} className="port port-hidden" />
    </div>
  )
}

function lanePath(sourceX: number, sourceY: number, targetX: number, targetY: number): [string, number, number] {
  const turn = targetX - 110
  const path = `M${sourceX} ${sourceY} L${turn} ${sourceY} C${targetX - 50} ${sourceY} ${targetX - 50} ${targetY} ${targetX} ${targetY}`
  return [path, (sourceX + turn) / 2, sourceY]
}

function backPath(sourceX: number, sourceY: number, targetX: number, targetY: number, floor = 0): [string, number, number] {
  const low = Math.max(floor, Math.max(sourceY, targetY) + 70)
  const right = sourceX + 30
  const left = targetX - 30
  const r = 10
  const path = [
    `M${sourceX} ${sourceY}`,
    `L${right - r} ${sourceY} Q${right} ${sourceY} ${right} ${sourceY + r}`,
    `L${right} ${low - r} Q${right} ${low} ${right - r} ${low}`,
    `L${left + r} ${low} Q${left} ${low} ${left} ${low - r}`,
    `L${left} ${targetY + r} Q${left} ${targetY} ${left + r} ${targetY}`,
    `L${targetX} ${targetY}`,
  ].join(' ')
  return [path, (right + left) / 2, low]
}

function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd }: EdgeProps) {
  const edge = (data ?? {}) as EdgeData
  const [path, midX, midY] = edge.back
    ? backPath(sourceX, sourceY, targetX, targetY, edge.low)
    : targetX - sourceX > COLUMN && Math.abs(targetY - sourceY) > 4
      ? lanePath(sourceX, sourceY, targetX, targetY)
      : getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })
  const canAdd = !edge.readOnly && !edge.stub && edge.insert && edge.onAdd
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={edge.stub ? undefined : markerEnd} className={`fedge ${edge.passed ? 'is-passed' : ''} ${edge.back ? 'is-back' : ''}`} interactionWidth={22} />
      {edge.label ? (
        <text className="fedge-label" x={edge.back ? midX : sourceX + 14} y={edge.back ? midY - 8 : sourceY - 8} textAnchor={edge.back ? 'middle' : 'start'}>
          {edge.label}
        </text>
      ) : null}
      {edge.items ? (
        <text className="fedge-items" x={midX} y={edge.label ? midY + 16 : midY - 9} textAnchor="middle">
          {edge.items} item{edge.items === 1 ? '' : 's'}
        </text>
      ) : null}
      {canAdd ? (
        <g
          className="fedge-add"
          transform={`translate(${midX} ${midY})`}
          role="button"
          tabIndex={0}
          aria-label="Add a step here"
          onClick={(event) => {
            event.stopPropagation()
            if (edge.insert) edge.onAdd?.(edge.insert)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            if (edge.insert) edge.onAdd?.(edge.insert)
          }}
        >
          <title>Add a step here</title>
          <circle r="11" />
          <path d="M-5 0H5M0 -5V5" />
        </g>
      ) : null}
    </>
  )
}

const nodeTypes = { trigger: FlowNode, step: FlowNode, add: AddNode }
const edgeTypes = { flow: FlowEdge }

const layoutKey = (node: Node) => (node.id === 'trigger' ? 'trigger' : ((node.data as FlowNodeData).step?.name ?? node.id))

export type CanvasProps = {
  flow: Flow
  catalog: CatalogPiece[]
  flows: Flow[]
  selected: StepPath | null
  onSelect: (path: StepPath | null) => void
  onOpen?: (path: StepPath) => void
  onMenu?: (path: StepPath, x: number, y: number) => void
  onAddAt?: (target: InsertTarget) => void
  onCloseMenu?: () => void
  onCloseContextMenu?: () => void
  onMove?: (key: string, position: { x: number; y: number }) => void
  onArrange?: () => void
  onDuplicate?: (path: StepPath) => void
  onDelete?: (path: StepPath) => void
  states?: StepStates
  hint?: string
  children?: ReactNode
}

function CanvasTools({ onArrange }: { onArrange?: () => void }) {
  const { fitView, zoomIn, zoomOut } = useReactFlow()
  return (
    <Panel position="bottom-left" className="cv-tools">
      <button title="Fit to view" aria-label="Fit to view" onClick={() => void fitView({ padding: 0.2, maxZoom: 1, duration: 200 })}>
        <Maximize />
      </button>
      <button title="Zoom in" aria-label="Zoom in" onClick={() => void zoomIn({ duration: 150 })}>
        <ZoomIn />
      </button>
      <button title="Zoom out" aria-label="Zoom out" onClick={() => void zoomOut({ duration: 150 })}>
        <ZoomOut />
      </button>
      {onArrange ? (
        <button title="Auto-arrange: discard manual positions" aria-label="Auto-arrange" onClick={onArrange}>
          <LayoutGrid />
        </button>
      ) : null}
    </Panel>
  )
}

function CanvasInner({ flow, catalog, flows, selected, onSelect, onOpen, onMenu, onAddAt, onCloseMenu, onCloseContextMenu, onMove, onArrange, onDuplicate, onDelete, states, hint, children }: CanvasProps) {
  const readOnly = Boolean(states)
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({})
  const { fitView } = useReactFlow()
  const layout = useMemo(() => layoutFlow(flow.steps), [flow.steps])
  const selectedId = selected ? pathId(selected) : null
  const autoArranged = Object.keys(flow.layout ?? {}).length === 0
  const placed = new Map(layout.nodes.filter((node) => node.type !== 'add').map((node) => [node.id, flow.layout?.[layoutKey(node)] ?? node.position]))
  const autoPositions = new Map(layout.nodes.map((node) => [node.id, node.position]))
  const stateOf = (node: Node) => (states ? states[node.id === 'trigger' ? 'trigger' : ((node.data as FlowNodeData).step?.name ?? '')] : undefined)
  const nodes = layout.nodes
    .filter((node) => !readOnly || node.type !== 'add')
    .map((node) => {
      let position = placed.get(node.id) ?? node.position
      if (node.type === 'add') {
        const anchor = (node.data as FlowNodeData).anchor ?? ''
        const moved = placed.get(anchor)
        const auto = autoPositions.get(anchor)
        if (moved && auto) position = { x: node.position.x + moved.x - auto.x, y: node.position.y + moved.y - auto.y }
      }
      return {
        ...node,
        position,
        measured: measured[node.id],
        draggable: !readOnly && node.type !== 'add',
        data: { ...(node.data as FlowNodeData), catalog, flows, flow, selected: node.id === selectedId, readOnly, state: stateOf(node)?.state, stateLabel: stateOf(node)?.label, onOpen, onDuplicate, onDelete, onAddAt } satisfies NodeData & { onAddAt?: (target: InsertTarget) => void },
      }
    })
  const visible = new Set(nodes.map((node) => node.id))
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const incoming = new Map(layout.edges.map((edge) => [edge.target, edge]))
  const bridged = layout.edges.map((edge) => {
    const into = visible.has(edge.source) ? undefined : incoming.get(edge.source)
    return into ? { ...edge, id: `${into.id}~${edge.id}`, source: into.source, sourceHandle: into.sourceHandle, data: { ...(edge.data as FlowEdgeData), label: (into.data as FlowEdgeData).label } } : edge
  })
  const shownEdges = bridged.filter((edge) => visible.has(edge.source) && visible.has(edge.target))
  const inbound = new Map<string, number>()
  for (const edge of shownEdges) inbound.set(edge.target, (inbound.get(edge.target) ?? 0) + 1)
  const edges = shownEdges
    .map((edge) => {
      const source = nodeById.get(edge.source)
      const target = nodeById.get(edge.target)
      const sourceState = source ? stateOf(source) : undefined
      const targetState = target ? stateOf(target) : undefined
      const passed = Boolean(states && sourceState?.state === 'ok' && targetState && targetState.state !== 'skip' && !(edge.data as FlowEdgeData).back)
      return {
        ...edge,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: passed ? 'var(--green)' : 'var(--ink4)' },
        data: { ...(edge.data as FlowEdgeData), passed, items: passed && inbound.get(edge.target) === 1 ? targetState?.items : undefined, readOnly, onAdd: onAddAt } satisfies EdgeData,
      }
    })
  const onNodesChange = (changes: NodeChange[]) => {
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) {
        const dimensions = change.dimensions
        setMeasured((current) => ({ ...current, [change.id]: dimensions }))
      }
      if (!readOnly && change.type === 'position' && change.position) {
        const node = nodes.find((candidate) => candidate.id === change.id)
        if (node) onMove?.(layoutKey(node), change.position)
      }
    }
  }
  useEffect(() => {
    const handle = setTimeout(() => void fitView({ padding: 0.2, maxZoom: 1 }), 50)
    return () => clearTimeout(handle)
  }, [layout.nodes.length, autoArranged, fitView])
  return (
    <div
      className="cv"
      onKeyDown={(event) => {
        const element = event.target as HTMLElement
        if (event.key !== 'Enter' || !onOpen || !element.classList.contains('react-flow__node')) return
        const node = nodeById.get(element.dataset.id ?? '')
        if (!node || node.type === 'add') return
        event.preventDefault()
        onOpen((node.data as FlowNodeData).path)
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={!readOnly}
        nodesConnectable={false}
        edgesFocusable={false}
        onNodesChange={onNodesChange}
        onNodeClick={(_, node) => {
          if (node.type === 'add') {
            const target = (node.data as FlowNodeData).target
            if (target) onAddAt?.(target)
            return
          }
          onCloseMenu?.()
          onSelect((node.data as FlowNodeData).path)
        }}
        onNodeDoubleClick={(_, node) => node.type !== 'add' && onOpen?.((node.data as FlowNodeData).path)}
        zoomOnDoubleClick={false}
        onNodeContextMenu={(event, node) => {
          event.preventDefault()
          if (node.type === 'add' || !onMenu) return
          onSelect((node.data as FlowNodeData).path)
          onMenu((node.data as FlowNodeData).path, event.clientX, event.clientY)
        }}
        onPaneClick={() => {
          onCloseMenu?.()
          onSelect(null)
        }}
        onPaneContextMenu={(event) => {
          event.preventDefault()
          onCloseMenu?.()
        }}
        onMoveStart={onCloseContextMenu}
        onNodeDragStart={onCloseContextMenu}
        minZoom={0.2}
        maxZoom={2}
        fitView
        colorMode="light"
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.4} />
        <CanvasTools onArrange={readOnly ? undefined : onArrange} />
      </ReactFlow>
      {children}
      {hint ? <span className="cv-hint">{hint}</span> : null}
    </div>
  )
}

export function FlowCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  )
}
