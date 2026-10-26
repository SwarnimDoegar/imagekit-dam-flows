import { ApplicationFailure } from '@temporalio/activity'
import { checkFormInputs, formInputsOf, ValidationError } from '../dsl'
import { searchMedia, toImageKitSearchQuery } from '../shared/media'
import { AccountDoc, FlowDoc, getCollections, RunDoc } from '../shared/mongo'
import type { ConnectionForRun, ConnectionRefreshInput, InterpretFlowInput, RefreshedCredential, ScheduledTriggerInput, StepRecord } from '../shared/run-types'
import { config } from '../shared/config'
import { createRun, ensureAccount, getTemporalClient, QuotaExceededError, startRun } from '../shared/runs'
import type { TriggerType } from '../dsl'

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
    taskQueue: config.flowsTaskQueue(),
    workflowId: refreshWorkflowId(input.connectionId),
    workflowIdConflictPolicy: 'USE_EXISTING',
    args: [input],
    workflowExecutionTimeout: '2 minutes',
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

export async function markRun(runId: string, status: RunDoc['status'], error?: string): Promise<void> {
  const { runs } = await getCollections()
  const finished = status === 'succeeded' || status === 'failed'
  await runs.updateOne({ _id: runId }, { $set: { status, ...(error ? { error } : {}), ...(finished ? { finishedAt: new Date() } : {}) } })
}

export async function recordStep(runId: string, name: string, record: StepRecord): Promise<void> {
  const { runs } = await getCollections()
  await runs.updateOne({ _id: runId, 'steps.name': { $ne: name } }, { $push: { steps: { name, ...record, finishedAt: new Date() } } })
}

type CallFlowRequest = { accountId: string; flowId: string; input: unknown; parent: { flowId: string; runId: string; depth: number }; wait: boolean }

export async function startCalledFlow(request: CallFlowRequest): Promise<{ runId: string; input?: InterpretFlowInput }> {
  const { flows } = await getCollections()
  const flow = await flows.findOne({ _id: request.flowId, accountId: request.accountId })
  if (!flow || flow.trigger.type !== 'flow.called') {
    throw ApplicationFailure.nonRetryable('The flow to run no longer exists or no longer uses the "Called by another flow" trigger', 'CalledFlowMissing')
  }
  if (!flow.enabled) {
    throw ApplicationFailure.nonRetryable(`Flow "${flow.name}" is turned off`, 'CalledFlowOff')
  }
  let input: Record<string, unknown>
  try {
    input = checkFormInputs(formInputsOf(flow.trigger) ?? [], (request.input && typeof request.input === 'object' ? request.input : {}) as Record<string, unknown>)
  } catch (error) {
    if (error instanceof ValidationError) throw ApplicationFailure.nonRetryable(`Flow "${flow.name}": ${error.message}`, 'CalledFlowInput')
    throw error
  }
  const account = await ensureAccount(request.accountId)
  const trigger = { input, calledBy: { flowId: request.parent.flowId, runId: request.parent.runId } }
  const options = { parentRunId: request.parent.runId, depth: request.parent.depth + 1 }
  if (request.wait) {
    const { run, input: runInput } = await createRun(account, flow, trigger, 'flow.called', options)
    return { runId: run._id, input: runInput }
  }
  const run = await startRun(account, flow, trigger, 'flow.called', options)
  return { runId: run._id }
}

export type ScheduledSummary = { started: number; found?: number; searchQuery?: string; stoppedBy?: string }

type ScheduledStarter = (account: AccountDoc, flow: FlowDoc, scheduledAt: string) => Promise<ScheduledSummary>

const SCHEDULED_STARTERS: Partial<Record<TriggerType, ScheduledStarter>> = {
  schedule: async (account, flow, scheduledAt) => {
    await startRun(account, flow, { scheduledAt }, 'schedule')
    return { started: 1 }
  },
  'search.scheduled': async (account, flow, scheduledAt) => {
    if (flow.trigger.type !== 'search.scheduled') return { started: 0 }
    const { query, limit } = flow.trigger
    const { files, total } = await searchMedia(account._id, query, limit)
    const searchQuery = toImageKitSearchQuery(query)
    let started = 0
    for (const [index, file] of files.entries()) {
      try {
        await startRun(account, flow, { scheduledAt, file, search: { query, searchQuery, total, index } }, 'search.scheduled')
        started += 1
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          return { started, found: total, searchQuery, stoppedBy: error.message }
        }
        throw error
      }
    }
    return { started, found: total, searchQuery }
  },
}

export async function startScheduledRuns({ accountId, flowId }: ScheduledTriggerInput): Promise<ScheduledSummary> {
  const { flows } = await getCollections()
  const flow = await flows.findOne({ _id: flowId, accountId })
  if (!flow || !flow.enabled) {
    return { started: 0, stoppedBy: 'Flow is missing or turned off' }
  }
  const starter = SCHEDULED_STARTERS[flow.trigger.type]
  if (!starter) {
    return { started: 0, stoppedBy: 'Flow no longer uses a scheduled trigger' }
  }
  return starter(await ensureAccount(accountId), flow, new Date().toISOString())
}
