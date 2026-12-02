import { childrenOf, definitionOf, lookupPath, triggerTitle, wholeTemplatePath } from '@dsl'
import { getStep, namesBefore, StepPath } from './tree'
import type { Flow } from './types'

export const REF_MIME = 'application/x-flow-ref'

export type SampleData = { item: unknown; trigger: unknown; steps: Record<string, unknown> }

export type DataRoot = { title: string; ref: string; data: unknown; hasData: boolean; hint?: string }

const ITEM_FIELD_TITLES: Record<string, string> = {
  file: 'File',
  files: 'Selected files',
  inputs: 'Form',
  input: 'Input',
  body: 'Webhook body',
  receivedAt: 'Received at',
  deliveryId: 'Delivery id',
  data: 'Event data',
  event: 'Event type',
  changes: 'Changes',
  changedFields: 'Changed fields',
  tagsAdded: 'Tags added',
  tagsRemoved: 'Tags removed',
  movedFrom: 'Moved from',
  movedTo: 'Moved to',
  search: 'Search',
  scheduledAt: 'Scheduled time',
  occurredAt: 'Event time',
  calledBy: 'Called by',
  runBy: 'Run by',
}

const TRIGGER_FIELD_TITLES: Record<string, string> = {
  kind: 'Run trigger',
  at: 'Run start time',
  user: 'Run by',
  inputs: 'Run form',
  event: 'Run event',
  scheduledAt: 'Scheduled time',
  search: 'Search',
  headers: 'Webhook headers',
  calledBy: 'Calling run',
  payload: 'Run test data',
}

const prettyKey = (key: string) => (/^\d+$/.test(key) ? `item ${Number(key) + 1}` : key)

export function labelForRef(ref: string): string {
  const parts = ref.split(/\.|\[(\d+)\]/).filter((part) => part !== undefined && part !== '')
  const tail = (from: number) => parts.slice(from).map(prettyKey)
  const titled = (titles: Record<string, string>, fallback: string) => {
    const title = titles[parts[1]]
    return title ? [title, ...tail(2)].join(' › ') : [fallback, ...tail(1)].join(' › ')
  }
  if (parts[0] === 'item') return titled(ITEM_FIELD_TITLES, 'Item')
  if (parts[0] === 'trigger') return titled(TRIGGER_FIELD_TITLES, 'Run details')
  if (parts[0] === 'loop') {
    if (parts[1] === 'index') return 'Loop item number'
    return ['Loop item', ...tail(2)].join(' › ')
  }
  if (parts[0] === 'steps') {
    const rest = tail(3)
    return rest.length ? [parts[1], ...rest].join(' › ') : `${parts[1]} (result)`
  }
  return ref
}

function lookup(root: unknown, path: string): unknown {
  try {
    return lookupPath(root, path)
  } catch {
    return undefined
  }
}

export function sampleScope(sample: SampleData) {
  return {
    item: sample.item ?? {},
    trigger: sample.trigger ?? {},
    steps: Object.fromEntries(Object.entries(sample.steps).map(([name, output]) => [name, { status: 'succeeded', output }])),
  }
}

export function sampleLoopItem(flow: Flow, path: StepPath, sample: SampleData): unknown {
  let item: unknown
  let ownerPath: StepPath = []
  let depth = 0
  while (depth < path.length) {
    ownerPath = [...ownerPath, path[depth]]
    const owner = getStep(flow.steps, ownerPath)
    const definition = owner ? definitionOf(owner) : undefined
    if (!owner || depth + 1 >= path.length) break
    if (definition?.loopItems) {
      const listPath = wholeTemplatePath(definition.loopItems(owner as never))
      const list = listPath ? lookup(sampleScope(sample), listPath) : undefined
      item = Array.isArray(list) ? list[0] : undefined
    }
    const child = childrenOf(owner).find((candidate) => {
      const childPath = candidate.path ?? [candidate.key]
      return childPath.every((key, offset) => path[depth + 1 + offset] === key)
    })
    if (!child) break
    const childPath = child.path ?? [child.key]
    ownerPath = [...ownerPath, ...childPath]
    depth += childPath.length + 1
  }
  return item
}

export function dataRoots(flow: Flow, path: StepPath, sample: SampleData): DataRoot[] {
  const { names, inLoop } = namesBefore(flow.steps, path)
  const roots: DataRoot[] = []
  roots.push({ title: triggerTitle(flow.trigger.type), ref: 'item', data: sample.item, hasData: sample.item !== undefined, hint: 'Test the trigger to see its data here' })
  roots.push({ title: 'Run details', ref: 'trigger', data: sample.trigger, hasData: sample.trigger !== undefined, hint: 'What started the run, and when' })
  if (inLoop) {
    const item = sampleLoopItem(flow, path, sample)
    roots.push({ title: 'Loop item', ref: 'loop.item', data: item, hasData: item !== undefined, hint: 'The current item of the loop' })
  }
  for (const name of names) {
    const data = sample.steps[name]
    roots.push({ title: name, ref: `steps.${name}.output`, data, hasData: data !== undefined, hint: 'No data yet: test this step or run the flow' })
  }
  return roots
}
