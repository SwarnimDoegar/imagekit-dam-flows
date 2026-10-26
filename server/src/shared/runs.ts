import { createHash, randomUUID } from 'node:crypto'
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client'
import Redis from 'ioredis'
import { config } from './config'
import type { InterpretFlowInput } from './run-types'
import { AccountDoc, FlowDoc, getCollections, RunDoc, RunSource } from './mongo'
import { retry } from './retry'

let temporal: Promise<Client> | undefined
let redis: Redis | undefined

export function getTemporalClient(): Promise<Client> {
  if (!temporal) {
    temporal = retry('temporal', async () => {
      const connection = await Connection.connect({ address: config.temporalAddress() })
      return new Client({ connection, namespace: config.temporalNamespace() })
    })
  }
  return temporal
}

export function getRedis(): Redis {
  return (redis ??= new Redis(config.redisUrl(), { maxRetriesPerRequest: 3 }))
}

export class QuotaExceededError extends Error {}

export async function ensureAccount(accountId: string, name?: string): Promise<AccountDoc> {
  const { accounts } = await getCollections()
  const now = new Date()
  const account = await accounts.findOneAndUpdate(
    { _id: accountId },
    { $set: { lastSeenAt: now, ...(name ? { name } : {}) }, $setOnInsert: { plan: config.defaultPlan(), createdAt: now, ...(name ? {} : { name: accountId }) } },
    { upsert: true, returnDocument: 'after' },
  )
  return account!
}

export async function consumeRunQuota(account: AccountDoc): Promise<void> {
  const hour = new Date().toISOString().slice(0, 13)
  const key = `quota:runs:${account._id}:${hour}`
  const used = await getRedis().incr(key)
  if (used === 1) {
    await getRedis().expire(key, 3700)
  }
  if (used > account.plan.runsPerHour) {
    throw new QuotaExceededError(`Run quota exceeded: ${account.plan.runsPerHour} runs per hour on this plan`)
  }
}

export type RunOptions = { startedBy?: string; parentRunId?: string; depth?: number; runId?: string }

export const eventRunId = (accountId: string, flowId: string, eventId: string) =>
  `${accountId}-${flowId.slice(0, 8)}-evt-${createHash('sha256').update(`${flowId}:${eventId}`).digest('hex').slice(0, 32)}`

function interpretInput(account: AccountDoc, flow: FlowDoc, run: RunDoc, depth: number): InterpretFlowInput {
  return { accountId: account._id, flowId: flow._id, flowVersion: flow.version, runId: run._id, steps: flow.steps, trigger: run.trigger, maxSteps: account.plan.maxSteps, depth }
}

export async function createRun(account: AccountDoc, flow: FlowDoc, trigger: unknown, source: RunSource, options: RunOptions = {}): Promise<{ run: RunDoc; input: InterpretFlowInput }> {
  await consumeRunQuota(account)
  const { runs } = await getCollections()
  const runId = options.runId ?? `${account._id}-${flow._id.slice(0, 8)}-${randomUUID()}`
  const run: RunDoc = {
    _id: runId,
    accountId: account._id,
    flowId: flow._id,
    flowName: flow.name,
    flowVersion: flow.version,
    source,
    status: 'queued',
    trigger,
    steps: [],
    startedBy: options.startedBy,
    parentRunId: options.parentRunId,
    createdAt: new Date(),
  }
  await runs.insertOne(run)
  return { run, input: interpretInput(account, flow, run, options.depth ?? 0) }
}

async function launch(account: AccountDoc, flow: FlowDoc, input: InterpretFlowInput): Promise<void> {
  const client = await getTemporalClient()
  try {
    await client.workflow.start('interpretFlow', {
      taskQueue: config.flowsTaskQueue(),
      workflowId: input.runId,
      args: [input],
      memo: { accountId: account._id, flowId: flow._id },
    })
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error
  }
}

export async function startRun(account: AccountDoc, flow: FlowDoc, trigger: unknown, source: RunSource, options: RunOptions = {}): Promise<RunDoc> {
  if (options.runId) {
    const { runs } = await getCollections()
    const existing = await runs.findOne({ _id: options.runId, accountId: account._id })
    if (existing) {
      if (existing.status === 'queued') await launch(account, flow, interpretInput(account, flow, existing, options.depth ?? 0))
      return existing
    }
  }
  const { run, input } = await createRun(account, flow, trigger, source, options)
  await launch(account, flow, input)
  return run
}
