import type { Edge, Node } from '@xyflow/react'
import { childLists, definitionOf, renameStepReferences, walkSteps } from '@dsl'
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
  let list: Step[] = steps
  let listPath: StepPath = []
  for (let depth = 0; depth < path.length; depth += 2) {
    const index = path[depth] as number
    list = getList(steps, listPath)
    for (let i = 0; i < index; i++) {
      names.push(list[i].name)
    }
    const owner = list[index]
    if (depth + 1 < path.length && owner) {
      if (definitionOf(owner).loopItems) {
        inLoop = true
      }
      listPath = [...listPath, index, path[depth + 1]]
    }
  }
  return { names, inLoop }
}

const NODE_WIDTH = 220
const ROW = 90
const ADD_SIZE = 28
const ADD_GAP = 52

type LayoutResult = { nodes: Node[]; edges: Edge[]; height: number; exits: string[] }

export const addNodeId = (listPath: StepPath) => `add:${listPath.length ? listPath.join('.') : 'root'}`

function addButton(listPath: StepPath, index: number, x: number, y: number, sources: string[], label?: string): { node: Node; edges: Edge[] } {
  const id = addNodeId(listPath)
  return {
    node: {
      id,
      type: 'add',
      position: { x: x + NODE_WIDTH / 2 - ADD_SIZE / 2, y },
      data: { path: [], target: { listPath, index }, anchor: sources[0] },
      draggable: false,
      selectable: false,
      width: ADD_SIZE,
      height: ADD_SIZE,
    },
    edges: sources.map((source) => ({ id: `${source}->${id}`, source, target: id, label, className: 'add-edge', style: { strokeDasharray: '4 4' } })),
  }
}

function layoutList(root: Step[], steps: Step[], listPath: StepPath, x: number, y: number, entries: string[], entryLabel?: string): LayoutResult {
  const nodes: Node[] = []
  const edges: Edge[] = []
  let cursorY = y
  let exits = entries
  let label = entryLabel
  steps.forEach((step, index) => {
    const path = [...listPath, index]
    const id = pathId(path)
    nodes.push({ id, position: { x, y: cursorY }, data: { path, step }, type: 'step', width: NODE_WIDTH })
    for (const source of exits) {
      edges.push({ id: `${source}->${id}`, source, target: id, label })
    }
    label = undefined
    cursorY += ROW
    const definition = definitionOf(step)
    const [first, second] = definition.children
    const lists = childLists(step)
    if (definition.layout === 'fork' && first && second) {
      const left = layoutList(root, lists[0], [...path, first.key], x - NODE_WIDTH * 0.7, cursorY, [id], first.label)
      const right = layoutList(root, lists[1], [...path, second.key], x + NODE_WIDTH * 0.7, cursorY, [id], second.label)
      nodes.push(...left.nodes, ...right.nodes)
      edges.push(...left.edges, ...right.edges)
      cursorY += Math.max(left.height, right.height, ROW * 0.4)
      exits = Array.from(new Set([...(lists[0].length ? left.exits : [id]), ...(lists[1].length ? right.exits : [id])]))
      return
    }
    if (definition.layout === 'repeat' && first) {
      const body = layoutList(root, lists[0], [...path, first.key], x + NODE_WIDTH * 1.3, cursorY - ROW, [id], first.label)
      nodes.push(...body.nodes)
      edges.push(...body.edges.map((edge) => (edge.source === id ? { ...edge, sourceHandle: 'body', type: 'smoothstep' } : edge)))
      if (lists[0].length > 0) {
        for (const source of body.exits) {
          edges.push({ id: `${source}->${id}-next`, source, target: id, targetHandle: 'back', label: 'next item', type: 'smoothstep', style: { strokeDasharray: '4 4' } })
        }
      }
      cursorY += Math.max(body.height - ROW * 0.5, 0)
      exits = [id]
      label = 'after all items'
      return
    }
    exits = [id]
  })
  const owner = listPath.length ? getStep(root, listPath.slice(0, -1)) : undefined
  const inLoopBody = owner ? definitionOf(owner).layout === 'repeat' : false
  const add = addButton(listPath, steps.length, x, steps.length ? cursorY + (inLoopBody ? 48 : 12) : cursorY, exits, label)
  nodes.push(add.node)
  edges.push(...add.edges)
  return { nodes, edges, height: cursorY - y + ADD_GAP, exits }
}

export function layoutFlow(steps: Step[]): { nodes: Node[]; edges: Edge[] } {
  const trigger: Node = { id: 'trigger', position: { x: 0, y: 0 }, data: { path: [] }, type: 'trigger', width: NODE_WIDTH }
  const result = layoutList(steps, steps, [], 0, ROW, ['trigger'])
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
  const child = definition.children.find((candidate) => candidate.key === listPath[listPath.length - 1])
  return `in the "${child?.label ?? String(listPath[listPath.length - 1])}" path of ${owner.name}`
}

export const afterTarget = (path: StepPath): InsertTarget =>
  path.length === 0 ? { listPath: [], index: 0 } : { listPath: path.slice(0, -1), index: (path[path.length - 1] as number) + 1 }

export const beforeTarget = (path: StepPath): InsertTarget => ({ listPath: path.slice(0, -1), index: path[path.length - 1] as number })
