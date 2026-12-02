import { getCollections, RunStepDoc, runStepId } from '../shared/mongo'
import type { ItemContext, ItemSelection, RunTriggerContext, StepRecord, StepRecordInput } from '../shared/run-types'
import { hydrateOutputs } from './ap-context'

export const LIST_SUFFIX = '#list'

const STEP_REFERENCE = /\{\{\s*steps\.([A-Za-z0-9_$-]+)/g

const WHOLE_STEPS = /\{\{\s*steps\s*(\}\}|\[)/

export function referencedSteps(value: unknown): Set<string> | 'all' {
  const names = new Set<string>()
  let all = false
  const visit = (node: unknown) => {
    if (all) return
    if (typeof node === 'string') {
      if (WHOLE_STEPS.test(node)) {
        all = true
        return
      }
      for (const match of node.matchAll(STEP_REFERENCE)) names.add(match[1])
    } else if (Array.isArray(node)) {
      node.forEach(visit)
    } else if (node && typeof node === 'object') {
      Object.values(node).forEach(visit)
    }
  }
  visit(value)
  return all ? 'all' : names
}

function ancestorPrefixes(prefix: string): string[] {
  const prefixes = ['']
  let position = 0
  while (position < prefix.length) {
    const end = prefix.indexOf('].', position)
    if (end < 0) break
    prefixes.push(prefix.slice(0, end + 2))
    position = end + 2
  }
  return prefixes
}

const toRecord = (doc: RunStepDoc): StepRecord => ({ status: doc.status, output: doc.output, error: doc.error, httpStatus: doc.httpStatus, httpHeaders: doc.httpHeaders, attempts: doc.attempts })

export async function buildContexts(selection: ItemSelection, refs: Set<string> | 'all' = 'all'): Promise<Map<number, ItemContext>> {
  const { runs, runSteps, runItems } = await getCollections()
  const run = await runs.findOne({ _id: selection.runId, accountId: selection.accountId }, { projection: { trigger: 1 } })
  if (!run) throw new Error(`Run ${selection.runId} does not exist`)
  const trigger = run.trigger as RunTriggerContext
  const prefixes = ancestorPrefixes(selection.prefix)
  const frame = selection.loop[selection.loop.length - 1]
  const itemDocs = new Map<number, { index: number; json?: unknown; parentIndex?: number }>()
  for (const item of await runItems.find({ runId: selection.runId, index: { $in: selection.items } }, { projection: { index: 1, json: 1, parentIndex: 1 } }).toArray()) itemDocs.set(item.index, item)
  let missing = Array.from(new Set(Array.from(itemDocs.values()).map((item) => item.parentIndex).filter((index): index is number => index !== undefined && !itemDocs.has(index))))
  while (missing.length) {
    const parents = await runItems.find({ runId: selection.runId, index: { $in: missing } }, { projection: { index: 1, parentIndex: 1 } }).toArray()
    for (const parent of parents) itemDocs.set(parent.index, parent)
    missing = Array.from(new Set(parents.map((item) => item.parentIndex).filter((index): index is number => index !== undefined && !itemDocs.has(index))))
  }
  const lineage = new Map<number, number[]>()
  for (const index of selection.items) {
    const chain: number[] = []
    const visited = new Set<number>()
    let current: number | undefined = index
    while (current !== undefined && !visited.has(current)) {
      visited.add(current)
      chain.unshift(current)
      current = itemDocs.get(current)?.parentIndex
    }
    lineage.set(index, chain)
  }
  const relevant = Array.from(new Set(Array.from(lineage.values()).flat()))
  const filter: Record<string, unknown> = { accountId: selection.accountId, runId: selection.runId, itemIndex: { $in: relevant } }
  if (refs !== 'all') {
    const names: string[] = []
    for (const prefix of prefixes) for (const name of refs) names.push(`${prefix}${name}`)
    if (frame) names.push(`${frame.name}${LIST_SUFFIX}`)
    filter.name = { $in: names }
  }
  const docs = refs !== 'all' && (filter.name as { $in: string[] }).$in.length === 0 ? [] as RunStepDoc[] : await runSteps.find(filter).toArray()
  const byItem = new Map<number, RunStepDoc[]>()
  for (const doc of docs) {
    const list = byItem.get(doc.itemIndex) ?? []
    list.push(doc)
    byItem.set(doc.itemIndex, list)
  }
  const contexts = new Map<number, ItemContext>()
  for (const index of selection.items) {
    const chain = lineage.get(index) ?? [index]
    const records = chain.flatMap((ancestor) => byItem.get(ancestor) ?? [])
    const steps: Record<string, StepRecord> = {}
    for (const ancestor of chain) for (const prefix of prefixes) {
      for (const doc of byItem.get(ancestor) ?? []) {
        if (!doc.name.startsWith(prefix)) continue
        const remainder = doc.name.slice(prefix.length)
        if (remainder.includes('[') || remainder.includes('.') || remainder.endsWith(LIST_SUFFIX)) continue
        steps[remainder] = toRecord(doc)
      }
    }
    let loop: ItemContext['loop']
    if (frame) {
      const listDoc = [...records].reverse().find((doc) => doc.name === `${frame.name}${LIST_SUFFIX}`)
      const hydrated = listDoc ? await hydrateOutputs(selection.accountId, { steps: { list: toRecord(listDoc) } }) : undefined
      const list = (hydrated?.steps.list.output as { items?: unknown[] } | undefined)?.items ?? []
      loop = { item: list[frame.index], index: frame.index }
    }
    const hydrated = await hydrateOutputs(selection.accountId, { steps })
    contexts.set(index, { trigger, item: itemDocs.get(index)?.json, steps: hydrated.steps, loop })
  }
  return contexts
}

export async function writeRecords(accountId: string, runId: string, records: StepRecordInput[], generation: number): Promise<void> {
  if (records.length === 0) return
  const { runs, runSteps } = await getCollections()
  const run = await runs.findOne({ _id: runId }, { projection: { expiresAt: 1 } })
  const finishedAt = new Date()
  try {
    await runSteps.bulkWrite(
      records.map((record) => {
        const _id = runStepId(runId, record.name, record.itemIndex)
        return {
          replaceOne: {
            filter: { _id, $or: [{ generation: { $exists: false } }, { generation: { $lte: generation } }] },
            replacement: {
              _id,
              runId,
              accountId,
              name: record.name,
              itemIndex: record.itemIndex,
              status: record.status,
              input: record.input,
              output: record.output,
              error: record.error,
              httpStatus: record.httpStatus,
              httpHeaders: record.httpHeaders,
              attempts: record.attempts,
              generation,
              finishedAt,
              expiresAt: run?.expiresAt,
            },
            upsert: true,
          },
        }
      }),
      { ordered: false },
    )
  } catch (error) {
    const writeErrors = (error as { writeErrors?: { code?: number }[] | { code?: number } }).writeErrors
    const list = Array.isArray(writeErrors) ? writeErrors : writeErrors ? [writeErrors] : []
    if (list.length === 0 || list.some((entry) => entry.code !== 11000)) throw error
  }
}
