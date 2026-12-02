import type { Edge, Node } from '@xyflow/react'
import { childLists, childrenOf, definitionOf, renameStepReferences, walkSteps } from '@dsl'
import type { Step } from './types'

export type StepPath = (string | number)[]
export type InsertTarget = { listPath: StepPath; index: number }

export const pathId = (path: StepPath) => (path.length === 0 ? 'trigger' : path.join('.'))

export function getList(steps: Step[], listPath: StepPath): Step[] {
  let current: unknown = steps
  for (const key of listPath) {
    current = (current as Record<string | number, unknown>)[key]
  }
  return current as Step[]
}

export function getStep(steps: Step[], path: StepPath): Step | undefined {
  if (path.length === 0) {
    return undefined
  }
  const list = getList(steps, path.slice(0, -1))
  return list?.[path[path.length - 1] as number]
}

export function updateAt(steps: Step[], path: StepPath, update: (step: Step) => Step): Step[] {
  const copy = structuredClone(steps)
  const list = getList(copy, path.slice(0, -1))
  const index = path[path.length - 1] as number
  list[index] = update(list[index])
  return copy
}

export function insertAt(steps: Step[], target: InsertTarget, step: Step): { steps: Step[]; path: StepPath } {
  const copy = structuredClone(steps)
  getList(copy, target.listPath).splice(target.index, 0, step)
  return { steps: copy, path: [...target.listPath, target.index] }
}

export function removeAt(steps: Step[], path: StepPath): Step[] {
  const copy = structuredClone(steps)
  getList(copy, path.slice(0, -1)).splice(path[path.length - 1] as number, 1)
  return copy
}

export function findPath(steps: Step[], name: string, base: StepPath = []): StepPath | null {
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]
    if (step.name === name) return [...base, index]
    const lists = childLists(step)
    const children = childrenOf(step)
    for (let at = 0; at < children.length; at++) {
      const found = findPath(lists[at], name, [...base, index, ...(children[at].path ?? [children[at].key])])
      if (found) return found
    }
  }
  return null
}

export function allStepNames(steps: Step[]): string[] {
  const names: string[] = []
  walkSteps(steps, (step) => names.push(step.name))
  return names
}

export function uniqueName(steps: Step[], base: string): string {
  return nextFreeName(new Set(allStepNames(steps)), base)
}

function nextFreeName(taken: Set<string>, base: string): string {
  const clean = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'step'
  if (!taken.has(clean)) {
    return clean
  }
  let counter = 2
  while (taken.has(`${clean}_${counter}`)) {
    counter += 1
  }
  return `${clean}_${counter}`
}

export function duplicateAt(steps: Step[], path: StepPath): { steps: Step[]; path: StepPath; renames: Record<string, string> } | null {
  const original = getStep(steps, path)
  if (!original) return null
  const taken = new Set(allStepNames(steps))
  const renames: Record<string, string> = {}
  const collect = (step: Step) => {
    const base = step.name.replace(/_\d+$/, '')
    renames[step.name] = nextFreeName(taken, base)
    taken.add(renames[step.name])
    childLists(step).forEach((list) => list.forEach(collect))
  }
  collect(original)
  let json = JSON.stringify(original)
  for (const [from, to] of Object.entries(renames)) {
    json = renameStepReferences(json, from, to)
  }
  const copy = JSON.parse(json) as Step
  const rename = (step: Step) => {
    step.name = renames[step.name] ?? step.name
    childLists(step).forEach((list) => list.forEach(rename))
  }
  rename(copy)
  const inserted = insertAt(steps, { listPath: path.slice(0, -1), index: (path[path.length - 1] as number) + 1 }, copy)
  return { ...inserted, renames }
}

export function moveAt(steps: Step[], path: StepPath, delta: number): { steps: Step[]; path: StepPath } | null {
  const index = path[path.length - 1] as number
  const listPath = path.slice(0, -1)
  const next = index + delta
  if (next < 0 || next >= getList(steps, listPath).length) return null
  const copy = structuredClone(steps)
  const list = getList(copy, listPath)
  const [step] = list.splice(index, 1)
  list.splice(next, 0, step)
  return { steps: copy, path: [...listPath, next] }
}

export function canMove(steps: Step[], path: StepPath, delta: number): boolean {
  if (path.length === 0) return false
  const next = (path[path.length - 1] as number) + delta
  return next >= 0 && next < getList(steps, path.slice(0, -1)).length
}

export function namesBefore(steps: Step[], path: StepPath): { names: string[]; inLoop: boolean } {
  const names: string[] = []
  let inLoop = false
  let listPath: StepPath = []
  let depth = 0
  while (depth < path.length) {
    const index = path[depth] as number
    const list = getList(steps, listPath)
    for (let i = 0; i < index; i++) {
      names.push(list[i].name)
    }
    const owner = list[index]
    if (depth + 1 >= path.length || !owner) break
    if (definitionOf(owner).loopItems) inLoop = true
    const child = childrenOf(owner).find((candidate) => {
      const childPath = candidate.path ?? [candidate.key]
      return childPath.every((key, offset) => path[depth + 1 + offset] === key)
    })
    if (!child) break
    const childPath = child.path ?? [child.key]
    listPath = [...listPath, index, ...childPath]
    depth += childPath.length + 1
  }
  return { names, inLoop }
}

const NODE_SIZE = 100
export const COLUMN = 220
const STUB_SIZE = 44
const ROW = 180
const STUB_GAP = 56
const LABELED_GAP = 96
const EMPTY_LANE = 90
const LOOP_RETURN = 40
const EMPTY_WIDTH = NODE_SIZE + LABELED_GAP + STUB_SIZE + 60 - COLUMN

type FlowHandle = { id: string; offset: number; label?: string }

export type FlowNodeData = { path: StepPath; step?: Step; handles: FlowHandle[]; height: number; loop?: boolean; target?: InsertTarget; anchor?: string }

export type FlowEdgeData = { insert?: InsertTarget; label?: string; back?: boolean; stub?: boolean; low?: number }

type Exit = { id: string; handle: string; offset: number; label?: string; target: InsertTarget }

type ListEnd = { kind: 'open' } | { kind: 'terminal' } | { kind: 'loop'; loopId: string }

type LayoutResult = { nodes: Node[]; edges: Edge[]; width: number; height: number; exits: Exit[] }

const HANDLE_PITCH = 24

const spread = (count: number, index: number) => (count === 2 ? [30, 70][index] : Math.round((100 * (index + 1)) / (count + 1)))

const heightFor = (handles: FlowHandle[]) => (handles.length <= 3 ? NODE_SIZE : (handles.length + 1) * HANDLE_PITCH)

const exitOf = (id: string, handle: FlowHandle, height: number, target: InsertTarget, label = handle.label): Exit => ({ id, handle: handle.id, offset: (handle.offset * height) / 100, label, target })

function handlesFor(step: Step | undefined): FlowHandle[] {
  if (!step) return [{ id: 'out', offset: 50 }]
  const definition = definitionOf(step)
  const children = childrenOf(step)
  if (definition.layout === 'fork' && children.length) return children.map((child, index) => ({ id: child.key, offset: spread(children.length, index), label: child.label }))
  if (definition.layout === 'repeat' && children.length) return [{ id: 'done', offset: 30, label: 'done' }, { id: 'body', offset: 70, label: children[0].label }]
  return [{ id: 'out', offset: 50 }]
}

const edgeId = (exit: Exit, target: string, targetHandle: string) => `${exit.id}:${exit.handle}->${target}:${targetHandle}`

function connect(exit: Exit, target: string, targetHandle: string, extra: Partial<FlowEdgeData> = {}): Edge {
  return {
    id: edgeId(exit, target, targetHandle),
    source: exit.id,
    sourceHandle: exit.handle,
    target,
    targetHandle,
    type: 'flow',
    data: { insert: exit.target, label: exit.label, ...extra },
  }
}

const addNodeId = (target: InsertTarget) => `add:${target.listPath.length ? target.listPath.join('.') : 'root'}:${target.index}`

function stubFor(exit: Exit, position: { x: number; y: number }): { node: Node; edge: Edge } {
  const id = addNodeId(exit.target)
  return {
    node: {
      id,
      type: 'add',
      position,
      data: { path: [], handles: [], height: STUB_SIZE, target: exit.target, anchor: exit.id } satisfies FlowNodeData,
      draggable: false,
      selectable: false,
      focusable: false,
      width: STUB_SIZE,
      height: STUB_SIZE,
    },
    edge: connect(exit, id, 'in', { stub: true }),
  }
}

const laneStub = (x: number, y: number) => ({ x: x - COLUMN + NODE_SIZE + LABELED_GAP, y: y + (NODE_SIZE - STUB_SIZE) / 2 })

function layoutList(steps: Step[], listPath: StepPath, x: number, y: number, entries: Exit[], end: ListEnd, positions: Map<string, { x: number; y: number }>): LayoutResult {
  const nodes: Node[] = []
  const edges: Edge[] = []
  let cursorX = x
  let height = steps.length ? ROW : 0
  let exits = entries
  steps.forEach((step, index) => {
    const path = [...listPath, index]
    const id = pathId(path)
    const handles = handlesFor(step)
    const definition = definitionOf(step)
    const children = childrenOf(step)
    const lists = childLists(step)
    const isLast = index === steps.length - 1
    const nodeHeight = heightFor(handles)
    nodes.push({ id, type: 'step', position: { x: cursorX, y }, data: { path, step, handles, height: nodeHeight, loop: definition.layout === 'repeat' } satisfies FlowNodeData, width: NODE_SIZE, height: nodeHeight })
    positions.set(id, { x: cursorX, y })
    for (const exit of exits) edges.push(connect(exit, id, 'in'))
    const after: InsertTarget = { listPath, index: index + 1 }
    if (definition.layout === 'fork' && children.length) {
      let childY = y
      let widest = 0
      const forkExits: Exit[] = []
      children.forEach((child, childIndex) => {
        const childPath = [...path, ...(child.path ?? [child.key])]
        const entry = exitOf(id, handles[childIndex], nodeHeight, { listPath: childPath, index: 0 }, child.label)
        const result = layoutList(lists[childIndex], childPath, cursorX + COLUMN, childY, [entry], isLast ? end : { kind: 'open' }, positions)
        nodes.push(...result.nodes)
        edges.push(...result.edges)
        forkExits.push(...result.exits)
        widest = Math.max(widest, result.width)
        childY += result.height
      })
      height = Math.max(height, childY - y, ROW, nodeHeight + ROW - NODE_SIZE)
      cursorX += COLUMN + widest
      exits = forkExits
      return
    }
    if (definition.layout === 'repeat' && children.length) {
      const child = children[0]
      const childPath = [...path, ...(child.path ?? [child.key])]
      const entry = exitOf(id, handles[1], nodeHeight, { listPath: childPath, index: 0 }, child.label)
      const body = layoutList(lists[0], childPath, cursorX + COLUMN, y + ROW, [entry], { kind: 'loop', loopId: id }, positions)
      const low = y + ROW + body.height - 10
      nodes.push(...body.nodes)
      edges.push(...body.edges.map((edge) => (edge.target === id && (edge.data as FlowEdgeData).back ? { ...edge, data: { ...edge.data, low } } : edge)))
      height = Math.max(height, ROW + Math.max(body.height, ROW * 0.5) + LOOP_RETURN)
      cursorX += COLUMN + body.width
      exits = [exitOf(id, handles[0], nodeHeight, after)]
      return
    }
    cursorX += COLUMN
    exits = [exitOf(id, handles[0], nodeHeight, after)]
  })
  if (end.kind === 'open' && steps.length) return { nodes, edges, width: cursorX - x, height, exits }
  if (end.kind === 'open') {
    const stubs = exits.map((exit) => stubFor(exit, laneStub(x, y)))
    return {
      nodes: stubs.map((stub) => stub.node),
      edges: stubs.map((stub) => stub.edge),
      width: EMPTY_WIDTH,
      height: EMPTY_LANE,
      exits: stubs.map((stub, index) => ({ id: stub.node.id, handle: 'out', offset: STUB_SIZE / 2, target: exits[index].target })),
    }
  }
  if (end.kind === 'loop' && steps.length) {
    for (const exit of exits) edges.push(connect(exit, end.loopId, 'back', { back: true, label: 'next item' }))
    return { nodes, edges, width: cursorX - x, height, exits: [] }
  }
  for (const exit of exits) {
    const source = positions.get(exit.id) ?? { x: 0, y: 0 }
    const position = steps.length ? { x: source.x + NODE_SIZE + (exit.label ? LABELED_GAP : STUB_GAP), y: source.y + exit.offset - STUB_SIZE / 2 } : laneStub(x, y)
    const stub = stubFor(exit, position)
    nodes.push(stub.node)
    edges.push(stub.edge)
  }
  return { nodes, edges, width: cursorX - x, height: steps.length ? height : EMPTY_LANE, exits: [] }
}

export function layoutFlow(steps: Step[]): { nodes: Node[]; edges: Edge[] } {
  const positions = new Map<string, { x: number; y: number }>([['trigger', { x: 0, y: 0 }]])
  const trigger: Node = { id: 'trigger', position: { x: 0, y: 0 }, data: { path: [], handles: [{ id: 'out', offset: 50 }], height: NODE_SIZE } satisfies FlowNodeData, type: 'trigger', width: NODE_SIZE, height: NODE_SIZE }
  const entry: Exit = { id: 'trigger', handle: 'out', offset: 50, target: { listPath: [], index: 0 } }
  const result = layoutList(steps, [], COLUMN, 0, [entry], { kind: 'terminal' }, positions)
  return { nodes: [trigger, ...result.nodes], edges: result.edges }
}

export function describeTarget(steps: Step[], target: InsertTarget): string {
  const { listPath, index } = target
  const list = getList(steps, listPath)
  if (index > 0 && list[index - 1]) return `after ${list[index - 1].name}`
  if (listPath.length === 0) return 'after the trigger'
  const owner = getStep(steps, listPath.slice(0, -1))
  if (!owner) return 'in this flow'
  const definition = definitionOf(owner)
  if (definition.layout === 'repeat') return `inside ${owner.name}`
  const child = childrenOf(owner).find((candidate) => {
    const childPath = candidate.path ?? [candidate.key]
    return childPath.every((key, index) => key === listPath[listPath.length - childPath.length + index])
  })
  return `in the "${child?.label ?? String(listPath[listPath.length - 1])}" path of ${owner.name}`
}

export const afterTarget = (path: StepPath): InsertTarget =>
  path.length === 0 ? { listPath: [], index: 0 } : { listPath: path.slice(0, -1), index: (path[path.length - 1] as number) + 1 }

export const beforeTarget = (path: StepPath): InsertTarget => ({ listPath: path.slice(0, -1), index: path[path.length - 1] as number })
