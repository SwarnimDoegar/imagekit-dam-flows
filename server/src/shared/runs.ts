import { createHash } from 'node:crypto'
import { Client, Connection, type ConnectionLike } from '@temporalio/client'
import Redis from 'ioredis'
import { config } from './config'
import { AccountDoc, getCollections, type RunStatus } from './mongo'
import { retry } from './retry'
import type { RunCurrentChange, RunWaitReason } from './run-types'

let temporal: Promise<Client> | undefined
let redis: Redis | undefined
let sharedWithWorkers = false

export function shareWorkerConnection(connection: ConnectionLike): void {
  temporal = Promise.resolve(new Client({ connection, namespace: config.temporalNamespace() }))
  sharedWithWorkers = true
}

export const eagerStart = (): { requestEagerStart?: true } => (sharedWithWorkers && config.eagerWorkflowStart() ? { requestEagerStart: true } : {})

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

const RUN_LIVE: RunStatus[] = ['queued', 'running', 'cancelling']

export async function changeRunCurrent(runId: string, step: string, change: RunCurrentChange): Promise<void> {
  const ops = { $ifNull: ['$current.ops', {}] }
  const field = { $literal: change.op }
  const waiting = change.state === 'waiting'
  const value = { state: change.state, ...(waiting && change.reason ? { reason: change.reason } : {}), ...(waiting && change.until ? { until: new Date(change.until) } : {}) }
  const entries = { $objectToArray: '$current.ops' }
  const state = { $cond: [{ $in: ['running', { $map: { input: entries, in: '$$this.v.state' } }] }, 'running', 'waiting'] }
  const shown = { $arrayElemAt: [{ $filter: { input: entries, cond: { $eq: ['$$this.v.state', 'waiting'] } } }, -1] }
  const detail = (name: 'reason' | 'until') => ({ $let: { vars: { op: shown }, in: { $ifNull: [`$$op.v.${name}`, '$$REMOVE'] } } })
  try {
    const { runs } = await getCollections()
    await runs.updateOne({ _id: runId, status: { $in: RUN_LIVE }, ...(change.open ? {} : { 'current.step': step }) }, [
      { $set: { current: { $cond: [{ $eq: ['$current.step', { $literal: step }] }, '$current', { step: { $literal: step }, ops: {} }] } } },
      { $set: { 'current.ops': change.state ? { $setField: { field, input: ops, value: { $literal: value } } } : { $unsetField: { field, input: ops } } } },
      { $set: { 'current.state': state, 'current.since': { $cond: [{ $eq: ['$current.state', state] }, '$current.since', new Date()] }, 'current.reason': detail('reason'), 'current.until': detail('until') } },
      { $set: { current: { $cond: [{ $eq: [{ $size: { $objectToArray: '$current.ops' } }, 0] }, '$$REMOVE', '$current'] } } },
    ])
  } catch (error) {
    console.warn(`run ${runId}: could not record the current step: ${(error as Error).message}`)
  }
}

export type LiveStep = { start: () => Promise<void>; end: () => Promise<void>; pause: (reason: RunWaitReason, until?: number) => Promise<void>; resume: () => Promise<void> }

export function liveStep(runId: string, step: string, op: string): LiveStep {
  return {
    start: () => changeRunCurrent(runId, step, { op, state: 'running', open: true }),
    end: () => changeRunCurrent(runId, step, { op }),
    pause: (reason, until) => changeRunCurrent(runId, step, { op, state: 'waiting', reason, until: until === undefined ? undefined : new Date(until).toISOString() }),
    resume: () => changeRunCurrent(runId, step, { op, state: 'running' }),
  }
}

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
  const key = `damflows:quota:runs:${account._id}:${hour}`
  const used = await getRedis().incr(key)
  if (used === 1) {
    await getRedis().expire(key, 3700)
  }
  if (used > account.plan.runsPerHour) {
    throw new QuotaExceededError(`Run quota exceeded: ${account.plan.runsPerHour} runs per hour on this plan`)
  }
}

const shortFlow = (flowId: string) => flowId.slice(0, 8)

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

export const eventRunId = (accountId: string, flowId: string, eventId: string) => `${accountId}-${shortFlow(flowId)}-evt-${digest(`${flowId}:${eventId}`)}`

export const scheduleRunId = (accountId: string, flowId: string, fireAt: string) => `${accountId}-${shortFlow(flowId)}-sch-${digest(`${flowId}:${fireAt}`)}`

export const webhookRunId = (accountId: string, flowId: string, deliveryId: string) => `${accountId}-${shortFlow(flowId)}-hook-${digest(`${flowId}:${deliveryId}`)}`

export const manualRunId = (accountId: string, flowId: string, requestId: string) => `${accountId}-${shortFlow(flowId)}-run-${digest(`${flowId}:${requestId}`)}`

export const flowsActiveKey = (accountId: string) => `damflows:active:${accountId}`

const FLOWS_ACTIVE_TTL_SECONDS = 24 * 3600

export const flowsRevisionKey = (accountId: string) => `damflows:rev:${accountId}`

export async function clearFlowsActive(accountId: string): Promise<void> {
  await getRedis().multi().del(flowsActiveKey(accountId)).incr(flowsRevisionKey(accountId)).expire(flowsRevisionKey(accountId), 30 * 24 * 3600).exec()
}

export async function flowsRevision(accountId: string): Promise<string> {
  return (await getRedis().get(flowsRevisionKey(accountId))) ?? '0'
}

export async function isFlowsActive(accountId: string): Promise<boolean> {
  const cached = await getRedis().get(flowsActiveKey(accountId))
  if (cached === '1' || cached === '0') return cached === '1'
  const { flows } = await getCollections()
  const active = (await flows.countDocuments({ accountId, enabled: true, state: 'enabled' }, { limit: 1 })) > 0
  await getRedis().set(flowsActiveKey(accountId), active ? '1' : '0', 'EX', FLOWS_ACTIVE_TTL_SECONDS)
  return active
}
