import { ApplicationFailure } from '@temporalio/activity'
import { checkFormInputs, formInputsOf, resolveTemplates, ValidationError } from '../dsl'
import { config } from '../shared/config'
import { searchMedia, toImageKitSearchQuery } from '../shared/media'
import { getCollections, RUN_CLOSED, runItemId, runStepId, type FlowDoc } from '../shared/mongo'
import { PRIORITY_ENGINE, type CallFlowRequest, type EligibilityInput, type EligibilityResult, type CallFlowStarted, type ConnectionForRun, type ConnectionRefreshInput, type CopyRunStateInput, type CurrentStepInput, type MarkRunInput, type RecordStepsInput, type RefreshedCredential, type ScheduledSearchInput } from '../shared/run-types'
import { changeRunCurrent, ensureAccount, getTemporalClient, QuotaExceededError } from '../shared/runs'
import { admit, snapshotOf, triggerContext } from '../engine/admission'
import { queueName } from '../engine/queues'
import { buildContexts, referencedSteps, writeRecords } from '../runner/contexts'

const MAX_RESULT_BYTES = 256 * 1024

export async function loadConnection(accountId: string, connectionId: string): Promise<ConnectionForRun> {
  const { connections } = await getCollections()
  const connection = await connections.findOne({ _id: connectionId, accountId })
  if (!connection) {
    throw ApplicationFailure.nonRetryable(`Connection ${connectionId} does not exist for this account`, 'ConnectionMissing')
  }
  if (connection.status === 'needs_reconnect') {
    throw ApplicationFailure.nonRetryable(`The account "${connection.name}" needs to be connected again: ${connection.problem ?? 'the service no longer accepts it'}`, 'ConnectionNeedsReconnect')
  }
  return {
    connectionId: connection._id,
    piece: connection.piece,
    method: connection.method,
    authType: connection.authType,
    version: connection.version ?? 1,
    refreshAfter: connection.refreshAfter,
    envelope: connection.envelope,
  }
}

export const refreshWorkflowId = (connectionId: string) => `connection-refresh-${connectionId}`

export async function ensureFreshConnection(input: ConnectionRefreshInput): Promise<void> {
  const client = await getTemporalClient()
  await client.workflow.execute('refreshConnection', {
    taskQueue: queueName('event', 0),
    workflowId: refreshWorkflowId(input.connectionId),
    workflowIdConflictPolicy: 'USE_EXISTING',
    args: [input],
    workflowExecutionTimeout: '2 minutes',
    priority: { priorityKey: PRIORITY_ENGINE },
  })
}

export async function saveRefreshedConnection(input: ConnectionRefreshInput & RefreshedCredential & { expectedVersion: number }): Promise<boolean> {
  const { connections } = await getCollections()
  const versionFilter = input.expectedVersion === 1 ? { $in: [1, null] } : input.expectedVersion
  const result = await connections.updateOne(
    { _id: input.connectionId, accountId: input.accountId, version: versionFilter as number },
    { $set: { envelope: input.envelope, refreshAfter: input.refreshAfter, refreshedAt: new Date(), version: input.expectedVersion + 1, status: 'active' }, $unset: { problem: '' } },
  )
  return result.modifiedCount === 1
}

export async function markConnectionNeedsReconnect(input: ConnectionRefreshInput & { problem: string }): Promise<void> {
  const { connections } = await getCollections()
  await connections.updateOne({ _id: input.connectionId, accountId: input.accountId }, { $set: { status: 'needs_reconnect', problem: input.problem.slice(0, 500) } })
}

export async function refreshDueConnections(): Promise<{ scheduled: number }> {
  const { connections } = await getCollections()
  const due = await connections
    .find({ status: { $ne: 'needs_reconnect' }, refreshAfter: { $lte: new Date(Date.now() + config.refreshMarginMs()).toISOString() } }, { projection: { _id: 1, accountId: 1 } })
    .limit(500)
    .toArray()
  const client = await getTemporalClient()
  let scheduled = 0
  for (const connection of due) {
    const input: ConnectionRefreshInput = { accountId: connection.accountId, connectionId: connection._id, marginMs: config.refreshMarginMs() }
    await client.workflow.start('refreshConnection', {
      taskQueue: queueName('event', 0),
      workflowId: refreshWorkflowId(connection._id),
      workflowIdConflictPolicy: 'USE_EXISTING',
      args: [input],
      workflowExecutionTimeout: '2 minutes',
      priority: { priorityKey: PRIORITY_ENGINE },
    })
    scheduled += 1
  }
  return { scheduled }
}

export async function markRun(input: MarkRunInput): Promise<void> {
  const { runs, runSteps, runItems } = await getCollections()
  const now = new Date()
  const closed = RUN_CLOSED.includes(input.status)
  const set: Record<string, unknown> = { status: input.status }
  if (input.error !== undefined) set.error = input.error
  if (input.stoppedAt !== undefined) set.stoppedAt = input.stoppedAt
  if (input.stoppedAtIndex !== undefined) set.stoppedAtIndex = input.stoppedAtIndex
  if (input.activeMs !== undefined) set.activeMs = input.activeMs
  if (input.batches !== undefined) set.batches = input.batches
  if (closed) {
    set.finishedAt = now
    set.expiresAt = new Date(now.getTime() + config.runRetentionMs())
  }
  if (input.status === 'running') {
    await runs.updateOne({ _id: input.runId, status: { $in: ['queued', 'running'] } }, { $set: set, $min: { startedAt: now } } as never)
    return
  }
  const result = await runs.updateOne({ _id: input.runId, status: { $nin: RUN_CLOSED } }, { $set: set, ...(closed ? { $unset: { current: '' } } : {}) } as never)
  if (closed && result.modifiedCount === 1) {
    await runSteps.updateMany({ runId: input.runId }, { $set: { expiresAt: set.expiresAt as Date } })
    await runItems.updateMany({ runId: input.runId }, { $set: { expiresAt: set.expiresAt as Date } })
  }
}

export async function markCurrent(input: CurrentStepInput): Promise<void> {
  await changeRunCurrent(input.runId, input.step, input)
}

export async function checkEligibility(input: EligibilityInput): Promise<EligibilityResult> {
  const { flows, runs } = await getCollections()
  const flow = await flows.findOne({ _id: input.flowId, accountId: input.accountId }, { projection: { enabled: 1, state: 1, name: 1 } })
  if (!flow) return { eligible: false, reason: 'The flow no longer exists' }
  if (!flow.enabled || flow.state !== 'enabled') return { eligible: false, reason: `Flow "${flow.name}" was turned off before this run started` }
  const run = await runs.findOne({ _id: input.runId }, { projection: { status: 1 } })
  if (run && (run.status === 'cancelling' || RUN_CLOSED.includes(run.status))) return { eligible: false, reason: `The run was ${run.status} before it started` }
  return { eligible: true }
}

export async function recordSteps(input: RecordStepsInput): Promise<void> {
  await writeRecords(input.accountId, input.runId, input.records, input.generation)
}

export async function collectRunOutputs(accountId: string, runId: string): Promise<Record<string, unknown> | undefined> {
  const { runSteps } = await getCollections()
  const docs = await runSteps.find({ accountId, runId, itemIndex: 0, status: 'succeeded' }).toArray()
  const outputs: Record<string, unknown> = {}
  for (const doc of docs) {
    if (doc.name.includes('[') || doc.name.includes('#')) continue
    outputs[doc.name] = doc.output
  }
  return JSON.stringify(outputs).length > MAX_RESULT_BYTES ? undefined : outputs
}

export async function copyRunState(input: CopyRunStateInput): Promise<{ copied: number; itemIndexes: number[]; nextItemIndex: number }> {
  const { runSteps, runItems, runs } = await getCollections()
  const source = await runs.findOne({ _id: input.sourceRunId, accountId: input.accountId }, { projection: { itemCount: 1 } })
  if (!source) throw ApplicationFailure.nonRetryable('The source run for this rerun no longer exists', 'MissingRun')
  const docs = await runSteps.find({ accountId: input.accountId, runId: input.sourceRunId }).toArray()
  const wanted = docs.filter((doc) => input.stepNames.some((name) => doc.name === name || doc.name.startsWith(`${name}[`) || doc.name.startsWith(`${name}#`)))
  if (wanted.length) await runSteps.bulkWrite(
    wanted.map((doc) => ({
      replaceOne: {
        filter: { _id: runStepId(input.runId, doc.name, doc.itemIndex) },
        replacement: { ...doc, _id: runStepId(input.runId, doc.name, doc.itemIndex), runId: input.runId, expiresAt: undefined },
        upsert: true,
      },
    })),
    { ordered: false },
  )
  const childIndexes = Array.from(new Set(wanted.flatMap((doc) => {
    const output = doc.output as { indexes?: unknown } | undefined
    return Array.isArray(output?.indexes) ? output.indexes.filter((index): index is number => Number.isInteger(index) && index >= source.itemCount) : []
  })))
  if (childIndexes.length) {
    const children = await runItems.find({ accountId: input.accountId, runId: input.sourceRunId, index: { $in: childIndexes } }).toArray()
    if (children.length) await runItems.bulkWrite(children.map((item) => ({ replaceOne: {
      filter: { _id: runItemId(input.runId, item.index) },
      replacement: { ...item, _id: runItemId(input.runId, item.index), runId: input.runId, expiresAt: undefined },
      upsert: true,
    } })))
  }
  let itemIndexes = Array.from({ length: source.itemCount }, (_, index) => index)
  const transform = [...input.topSteps].reverse().find((step) => step.kind === 'splitOut' || step.kind === 'aggregate')
  if (transform?.kind === 'splitOut') {
    itemIndexes = wanted.filter((doc) => doc.name === transform.name).sort((left, right) => left.itemIndex - right.itemIndex).flatMap((doc) => {
      const output = doc.output as { indexes?: number[] } | undefined
      return output?.indexes ?? []
    })
  } else if (transform?.kind === 'aggregate') {
    const indexes = wanted.filter((doc) => doc.name === transform.name).map((doc) => doc.itemIndex).sort((left, right) => left - right)
    itemIndexes = indexes.slice(0, 1)
  }
  return { copied: wanted.length, itemIndexes, nextItemIndex: Math.max(source.itemCount, ...childIndexes.map((index) => index + 1)) }
}

export async function startCalledFlow(request: CallFlowRequest): Promise<CallFlowStarted> {
  const { flows } = await getCollections()
  const flow = await flows.findOne({ _id: request.flowId, accountId: request.accountId })
  if (!flow || flow.trigger.type !== 'flow.called') {
    throw ApplicationFailure.nonRetryable('The flow to run no longer exists or no longer uses the "Called by another flow" trigger', 'CalledFlowMissing')
  }
  if (!flow.enabled || flow.state !== 'enabled') {
    throw ApplicationFailure.nonRetryable(`Flow "${flow.name}" is turned off`, 'CalledFlowOff')
  }
  const contexts = await buildContexts(request, referencedSteps(request.value))
  const context = contexts.get(request.items[0])
  const resolved = context ? resolveTemplates(request.value, context) : {}
  let input: Record<string, unknown>
  try {
    input = checkFormInputs(formInputsOf(flow.trigger) ?? [], (resolved && typeof resolved === 'object' ? resolved : {}) as Record<string, unknown>)
  } catch (error) {
    if (error instanceof ValidationError) throw ApplicationFailure.nonRetryable(`Flow "${flow.name}": ${error.message}`, 'CalledFlowInput')
    throw error
  }
  const account = await ensureAccount(request.accountId)
  const trigger = triggerContext('flow.called', { calledBy: { flowId: request.parent.flowId, runId: request.parent.runId }, inputs: input })
  try {
    const result = await admit({
      account,
      flow: await snapshotOf(flow),
      source: 'flow.called',
      trigger,
      items: [{ json: input }],
      runId: request.childRunId,
      parentRunId: request.parent.runId,
      depth: request.parent.depth + 1,
      queue: request.wait ? request.parent.queue : undefined,
      family: request.wait ? undefined : 'background',
      startWorkflow: !request.wait,
    })
    if (result.outcome === 'skipped') return { runId: result.run._id, skipped: result.run.error }
    return { runId: result.run._id, input: request.wait ? result.input : undefined }
  } catch (error) {
    if (error instanceof QuotaExceededError || error instanceof ValidationError) throw ApplicationFailure.nonRetryable(error.message, 'CalledFlowRefused')
    throw error
  }
}

export type ScheduledSummary = { started: number; found?: number; taken?: number; searchQuery?: string; stoppedBy?: string; runId?: string }

export async function runSearchAndAdmit(input: ScheduledSearchInput): Promise<ScheduledSummary> {
  const { flows } = await getCollections()
  const flow = await flows.findOne({ _id: input.flowId, accountId: input.accountId })
  if (!flow || !flow.enabled || flow.state !== 'enabled' || flow.trigger.type !== 'search.scheduled') {
    return { started: 0, stoppedBy: 'Flow is missing, turned off or no longer a scheduled search' }
  }
  const { query, limit, fetchAll } = flow.trigger
  const cap = config.maxItemsPerRun()
  const files = [] as Awaited<ReturnType<typeof searchMedia>>['files']
  let total = 0
  do {
    const page = await searchMedia(input.accountId, query, Math.min(fetchAll ? cap - files.length : limit, 1000), files.length)
    total = page.total
    files.push(...page.files)
    if (!fetchAll || page.files.length === 0) break
  } while (files.length < Math.min(total, cap))
  const searchQuery = toImageKitSearchQuery(query)
  if (files.length === 0) return { started: 0, found: total, taken: 0, searchQuery }
  const account = await ensureAccount(input.accountId)
  try {
    const result = await admit({
      account,
      flow: await snapshotOf(flow),
      source: 'search.scheduled',
      trigger: triggerContext('search.scheduled', { scheduledAt: input.scheduledAt, search: { query, searchQuery, total, returned: files.length, taken: files.length } }),
      items: files.map((file) => ({ json: { file, scheduledAt: input.scheduledAt } })),
      runId: input.runId,
    })
    return { started: result.outcome === 'skipped' ? 0 : 1, found: total, taken: files.length, searchQuery, runId: result.run._id, stoppedBy: result.run.error }
  } catch (error) {
    if (error instanceof QuotaExceededError) return { started: 0, found: total, taken: files.length, searchQuery, stoppedBy: error.message }
    throw error
  }
}

export type SweepSummary = { archived: number; deleted: number }

async function purgeFlowRuns(flow: FlowDoc): Promise<void> {
  const { runs, runSteps, runItems } = await getCollections()
  const ids = await runs.find({ accountId: flow.accountId, flowId: flow._id }, { projection: { _id: 1 } }).map((run) => run._id).toArray()
  if (ids.length === 0) return
  await runSteps.deleteMany({ runId: { $in: ids } })
  await runItems.deleteMany({ runId: { $in: ids } })
  await runs.deleteMany({ _id: { $in: ids } })
}

export async function sweepFlowStates(): Promise<SweepSummary> {
  const { flows, flowVersions, schedules } = await getCollections()
  const now = Date.now()
  let archived = 0
  let deleted = 0
  const toArchive = await flows.find({ state: 'disabled', stateChangedAt: { $lte: new Date(now - config.archiveAfterMs()) } }).toArray()
  for (const flow of toArchive) {
    const result = await flows.updateOne({ _id: flow._id, state: 'disabled', version: flow.version }, { $set: { state: 'archived', stateChangedAt: new Date(), updatedAt: new Date() } })
    if (result.modifiedCount !== 1) continue
    await purgeFlowRuns(flow)
    archived += 1
  }
  const toDelete = await flows.find({ state: 'archived', stateChangedAt: { $lte: new Date(now - config.deleteAfterMs()) } }).toArray()
  for (const flow of toDelete) {
    await purgeFlowRuns(flow)
    await flowVersions.deleteMany({ flowId: flow._id })
    await schedules.deleteOne({ _id: flow._id })
    const result = await flows.deleteOne({ _id: flow._id, state: 'archived' })
    deleted += result.deletedCount
  }
  return { archived, deleted }
}
