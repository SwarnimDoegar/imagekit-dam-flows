import { definitionOf, lookupPath, triggerTitle, wholeTemplatePath } from '@dsl'
import { getStep, namesBefore, StepPath } from './tree'
import type { Flow } from './types'

export const REF_MIME = 'application/x-flow-ref'

export type SampleData = { trigger: unknown; steps: Record<string, unknown> }

export type DataRoot = { title: string; ref: string; data: unknown; hasData: boolean; hint?: string }

const TRIGGER_FIELD_TITLES: Record<string, string> = {
  file: 'File',
  files: 'Selected files',
  inputs: 'Form',
  input: 'Input',
  body: 'Webhook body',
  data: 'Event data',
  event: 'Event type',
  changedFields: 'Changed fields',
  tagsAdded: 'Tags added',
  tagsRemoved: 'Tags removed',
  movedFrom: 'Moved from',
  movedTo: 'Moved to',
  search: 'Search',
  scheduledAt: 'Scheduled time',
  occurredAt: 'Event time',
  runBy: 'Run by',
}

const prettyKey = (key: string) => (/^\d+$/.test(key) ? `item ${Number(key) + 1}` : key)

export function labelForRef(ref: string): string {
  const parts = ref.split(/\.|\[(\d+)\]/).filter((part) => part !== undefined && part !== '')
  const tail = (from: number) => parts.slice(from).map(prettyKey)
  if (parts[0] === 'trigger') {
    const title = TRIGGER_FIELD_TITLES[parts[1]]
    return title ? [title, ...tail(2)].join(' › ') : ['Trigger', ...tail(1)].join(' › ')
  }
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

export function sampleLoopItem(flow: Flow, path: StepPath, sample: SampleData): unknown {
  let item: unknown
  for (let depth = 0; depth < path.length; depth += 2) {
    const owner = getStep(flow.steps, path.slice(0, depth + 1))
    const definition = owner ? definitionOf(owner) : undefined
    if (!owner || !definition?.loopItems || depth + 1 >= path.length) continue
    const listPath = wholeTemplatePath(definition.loopItems(owner as never))
    const list = listPath ? lookup({ trigger: sample.trigger, steps: Object.fromEntries(Object.entries(sample.steps).map(([name, output]) => [name, { output }])) }, listPath) : undefined
    item = Array.isArray(list) ? list[0] : undefined
  }
  return item
}

export function dataRoots(flow: Flow, path: StepPath, sample: SampleData): DataRoot[] {
  const { names, inLoop } = namesBefore(flow.steps, path)
  const roots: DataRoot[] = []
  roots.push({ title: triggerTitle(flow.trigger.type), ref: 'trigger', data: sample.trigger, hasData: sample.trigger !== undefined, hint: 'Test the trigger to see its data here' })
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
