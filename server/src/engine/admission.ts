import { randomUUID } from 'node:crypto'
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client'
import { MAX_CHAIN_DEPTH, ValidationError, type Step, type TriggerConfig } from '../dsl'
import { stepMetaFor } from '../shared/catalog'
import { config } from '../shared/config'
import { AccountDoc, FlowDoc, flowVersionId, getCollections, RerunMode, RunDoc, runItemId, RunSource } from '../shared/mongo'
import { PRIORITY_CUSTOMER, type EngineLimits, type InterpretFlowInput, type ResumePoint, type RunItem, type RunTriggerContext } from '../shared/run-types'
import { consumeRunQuota, eagerStart, getTemporalClient, QuotaExceededError } from '../shared/runs'
import { queueFor, type QueueFamily } from './queues'

const MAX_ITEM_BYTES = 256 * 1024

const ITEM_WRITE_CHUNK = 500

export type FlowSnapshot = { flowId: string; name: string; version: number; trigger: TriggerConfig; steps: Step[]; enabled: boolean }

export type AdmissionRequest = {
  account: AccountDoc
  flow: FlowSnapshot
  source: RunSource
  trigger: RunTriggerContext
  items: RunItem[]
  runId?: string
  startedBy?: string
  parentRunId?: string
  depth?: number
  family?: QueueFamily
  queue?: string
  rerunOf?: string
  rerunMode?: RerunMode
  resume?: ResumePoint
  allowDisabled?: boolean
  startWorkflow?: boolean
}

export type AdmissionResult = { run: RunDoc; outcome: 'started' | 'duplicate' | 'skipped' | 'created'; input?: InterpretFlowInput }

export async function snapshotOf(flow: FlowDoc): Promise<FlowSnapshot> {
  const { flowVersions } = await getCollections()
  const published = await flowVersions.findOne({ _id: flowVersionId(flow._id, flow.version) })
  return {
    flowId: flow._id,
    name: flow.name,
    version: flow.version,
    trigger: published?.trigger ?? flow.trigger,
    steps: published?.steps ?? flow.steps,
    enabled: flow.enabled && flow.state === 'enabled',
  }
}

export async function snapshotOfVersion(accountId: string, flowId: string, version: number): Promise<FlowSnapshot | undefined> {
  const { flows, flowVersions } = await getCollections()
  const flow = await flows.findOne({ _id: flowId, accountId })
  if (!flow) return undefined
  if (flow.version === version) return snapshotOf(flow)
  const published = await flowVersions.findOne({ _id: flowVersionId(flowId, version) })
  if (!published) return undefined
  return { flowId, name: published.name, version, trigger: published.trigger, steps: published.steps, enabled: flow.enabled && flow.state === 'enabled' }
}

export function triggerContext(kind: RunSource, extra: Omit<RunTriggerContext, 'kind' | 'at'> = {}): RunTriggerContext {
  return { kind, at: new Date().toISOString(), ...extra }
}

function chooseQueue(request: AdmissionRequest): string {
  if (request.queue) return request.queue
  const family: QueueFamily = request.family ?? (request.source === 'manual' ? 'ondemand' : 'event')
  return queueFor(family, request.account._id)
}

export function engineLimits(accountId: string, steps: Step[]): EngineLimits {
  return {
    batchSize: config.batchSize(),
    maxItemsPerRun: config.maxItemsPerRun(),
    transferBatchSize: config.transferBatchSize(),
    maxBatchesInFlight: config.maxBatchesInFlight(),
    continueAfterBatches: config.continueAfterBatches(),
    backgroundQueue: queueFor('background', accountId),
    steps: stepMetaFor(steps),
  }
}

export function interpretInput(account: AccountDoc, flow: FlowSnapshot, run: RunDoc, resume?: ResumePoint): InterpretFlowInput {
  return {
    accountId: account._id,
    flowId: flow.flowId,
    flowVersion: flow.version,
    runId: run._id,
    queue: run.queue,
    steps: flow.steps,
    trigger: run.trigger,
    itemCount: run.itemCount,
    plan: { weight: account.plan.weight, activeTimeMs: account.plan.activeTimeMs },
    depth: run.depth,
    engine: engineLimits(account._id, flow.steps),
    resume,
  }
}

export async function startWorkflow(account: AccountDoc, run: RunDoc, input: InterpretFlowInput): Promise<'started' | 'duplicate'> {
  const client = await getTemporalClient()
  try {
    await client.workflow.start('interpretFlow', {
      taskQueue: run.queue,
      workflowId: run._id,
      args: [input],
      memo: { accountId: account._id, flowId: run.flowId },
      priority: { priorityKey: PRIORITY_CUSTOMER, fairnessKey: account._id, fairnessWeight: account.plan.weight },
      ...eagerStart(),
    })
    return 'started'
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return 'duplicate'
    throw error
  }
}

async function storeItems(accountId: string, runId: string, items: RunItem[]): Promise<void> {
  const { runItems } = await getCollections()
  for (let start = 0; start < items.length; start += ITEM_WRITE_CHUNK) {
    const chunk = items.slice(start, start + ITEM_WRITE_CHUNK).map((item, offset) => ({ _id: runItemId(runId, start + offset), runId, accountId, index: start + offset, json: item.json }))
    try {
      await runItems.insertMany(chunk, { ordered: false })
    } catch (error) {
      const writeErrors = (error as { writeErrors?: { code?: number }[] | { code?: number } }).writeErrors
      const list = Array.isArray(writeErrors) ? writeErrors : writeErrors ? [writeErrors] : []
      if (list.length === 0 || list.some((entry) => entry.code !== 11000)) throw error
    }
  }
}

export async function restartQueued(account: AccountDoc, run: RunDoc): Promise<'started' | 'duplicate' | 'missing'> {
  const snapshot = await snapshotOfVersion(account._id, run.flowId, run.flowVersion)
  if (!snapshot) return 'missing'
  return startWorkflow(account, run, interpretInput(account, snapshot, run, run.resume))
}

export async function admit(request: AdmissionRequest): Promise<AdmissionResult> {
  const { account, flow } = request
  let items = request.items
  if (request.rerunOf) {
    const { runs } = await getCollections()
    const source = await runs.findOne({ _id: request.rerunOf, accountId: account._id }, { projection: { itemCount: 1 } })
    if (!source) throw new ValidationError('The source run for this rerun no longer exists')
    items = items.slice(0, source.itemCount)
  }
  if (items.length === 0) throw new ValidationError('A run needs at least one item')
  if (items.length > config.maxItemsPerRun()) throw new ValidationError(`A run can process at most ${config.maxItemsPerRun()} items; this one has ${items.length}`)
  for (const [index, item] of items.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(item.json ?? null))
    if (bytes > MAX_ITEM_BYTES) throw new ValidationError(`Item ${index} is ${Math.round(bytes / 1024)} KB; one item can be at most ${Math.round(MAX_ITEM_BYTES / 1024)} KB`)
  }
  const depth = request.depth ?? 0
  const { runs } = await getCollections()
  const runId = request.runId ?? `${account._id}-${flow.flowId.slice(0, 8)}-${randomUUID()}`
  const queue = chooseQueue(request)
  const run: RunDoc = {
    _id: runId,
    accountId: account._id,
    flowId: flow.flowId,
    flowName: flow.name,
    flowVersion: flow.version,
    source: request.source,
    status: 'queued',
    queue,
    trigger: request.trigger,
    itemCount: items.length,
    depth,
    resume: request.resume,
    startedBy: request.startedBy,
    parentRunId: request.parentRunId,
    rerunOf: request.rerunOf,
    rerunMode: request.rerunMode,
    activeMs: 0,
    batches: 0,
    createdAt: new Date(),
  }
  let skipped: string | undefined
  if (!flow.enabled && !request.allowDisabled) skipped = `Flow "${flow.name}" is turned off`
  else if (depth > MAX_CHAIN_DEPTH) skipped = `Flows can start other flows at most ${MAX_CHAIN_DEPTH} levels deep`
  if (skipped) {
    const skippedRun: RunDoc = { ...run, status: 'skipped', error: skipped, finishedAt: new Date(), expiresAt: new Date(Date.now() + config.runRetentionMs()) }
    await runs.insertOne(skippedRun).catch((error) => {
      if ((error as { code?: number }).code !== 11000) throw error
    })
    return { run: skippedRun, outcome: 'skipped' }
  }
  try {
    await runs.insertOne({ ...run, itemsReady: false })
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
    const existing = await runs.findOne({ _id: runId, accountId: account._id })
    if (!existing) throw error
    if (existing.itemsReady === false) return { run: existing, outcome: 'duplicate' }
    const snapshot = (await snapshotOfVersion(account._id, existing.flowId, existing.flowVersion)) ?? flow
    const existingInput = interpretInput(account, snapshot, existing, existing.resume)
    if (existing.status === 'queued' && request.startWorkflow !== false) await startWorkflow(account, existing, existingInput)
    return { run: existing, outcome: 'duplicate', input: existingInput }
  }
  await storeItems(account._id, runId, items)
  await runs.updateOne({ _id: runId }, { $set: { itemsReady: true } })
  try {
    await consumeRunQuota(account)
  } catch (error) {
    if (error instanceof QuotaExceededError) {
      const now = new Date()
      await runs.updateOne({ _id: runId, status: 'queued' }, { $set: { status: 'skipped', error: error.message, finishedAt: now, expiresAt: new Date(now.getTime() + config.runRetentionMs()) } })
    }
    throw error
  }
  const input = interpretInput(account, flow, run, request.resume)
  if (request.startWorkflow === false) return { run, outcome: 'created', input }
  const outcome = await startWorkflow(account, run, input)
  return { run, outcome, input }
}
