import { randomUUID } from 'node:crypto'
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client'
import { scheduleOf } from '../dsl'
import { config } from '../shared/config'
import { getCollections, RUN_CLOSED, type ScheduleDoc } from '../shared/mongo'
import { PRIORITY_ENGINE, type ScheduledSearchInput } from '../shared/run-types'
import { eagerStart, ensureAccount, getTemporalClient, QuotaExceededError, scheduleRunId } from '../shared/runs'
import { latestDueFireTime, nextFireTime } from '../shared/schedules'
import { admit, restartQueued, snapshotOf, triggerContext } from './admission'
import { queueFor } from './queues'

const log = (message: string) => console.log(`[scheduler] ${message}`)

const RECOVERY_INTERVAL_MS = 30_000

const RECOVERY_AGE_MS = 60_000

async function claimDue(now: Date): Promise<ScheduleDoc | null> {
  const { schedules } = await getCollections()
  return schedules.findOneAndUpdate(
    { nextFireAt: { $lte: now }, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
    { $set: { leaseUntil: new Date(now.getTime() + config.scheduleLeaseMs()), leaseToken: randomUUID() } },
    { sort: { nextFireAt: 1 }, returnDocument: 'after' },
  )
}

export async function fireSchedule(row: ScheduleDoc): Promise<string> {
  const { flows, schedules } = await getCollections()
  const flow = await flows.findOne({ _id: row._id, accountId: row.accountId })
  const schedule = flow ? scheduleOf(flow.trigger) : undefined
  if (!flow || !schedule || !flow.enabled || flow.state !== 'enabled') {
    await schedules.deleteOne({ _id: row._id, leaseToken: row.leaseToken })
    return 'removed'
  }
  const now = new Date()
  const due = latestDueFireTime(row.spec, row.timezone, row.nextFireAt, now)
  const skippedOccurrences = due.getTime() === row.nextFireAt.getTime() ? 0 : 1
  const fireAt = due.toISOString()
  const account = await ensureAccount(flow.accountId)
  const runId = scheduleRunId(account._id, flow._id, fireAt)
  let outcome = 'started'
  try {
    if (flow.trigger.type === 'search.scheduled') {
      const client = await getTemporalClient()
      const input: ScheduledSearchInput = { accountId: account._id, flowId: flow._id, runId, scheduledAt: fireAt }
      try {
        await client.workflow.start('scheduledSearch', {
          taskQueue: queueFor('event', account._id),
          workflowId: `${runId}-search`,
          args: [input],
          priority: { priorityKey: PRIORITY_ENGINE, fairnessKey: account._id, fairnessWeight: account.plan.weight },
          workflowExecutionTimeout: '1 hour',
          ...eagerStart(),
        })
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error
        outcome = 'duplicate'
      }
    } else {
      const result = await admit({
        account,
        flow: await snapshotOf(flow),
        source: 'schedule',
        trigger: triggerContext('schedule', { scheduledAt: fireAt }),
        items: [{ json: { scheduledAt: fireAt } }],
        runId,
      })
      outcome = result.outcome
    }
  } catch (error) {
    if (!(error instanceof QuotaExceededError)) throw error
    outcome = `skipped: ${error.message}`
  }
  const next = nextFireTime(row.spec, row.timezone, due)
  const advanced = await schedules.updateOne({ _id: row._id, leaseToken: row.leaseToken }, { $set: { nextFireAt: next, updatedAt: new Date() }, $unset: { leaseUntil: '', leaseToken: '' } })
  if (advanced.matchedCount === 0) outcome += ' (schedule edited while firing; the edit wins)'
  if (skippedOccurrences) outcome += ` (caught up: fired the latest missed time ${fireAt}, first missed ${row.nextFireAt.toISOString()})`
  return outcome
}

export async function pollSchedules(): Promise<number> {
  let fired = 0
  for (;;) {
    const row = await claimDue(new Date())
    if (!row) return fired
    fired += 1
    try {
      const outcome = await fireSchedule(row)
      log(`${row.accountId}: flow ${row._id} due ${row.nextFireAt.toISOString()} -> ${outcome}`)
    } catch (error) {
      log(`${row.accountId}: flow ${row._id} could not be fired, the lease expires in ${Math.round(config.scheduleLeaseMs() / 1000)} s: ${(error as Error).message}`)
    }
  }
}

export async function recoverQueuedRuns(): Promise<number> {
  const { runs } = await getCollections()
  const cutoff = new Date(Date.now() - RECOVERY_AGE_MS)
  const client0 = await getTemporalClient()
  for (const run of await runs.find({ status: 'cancelling', createdAt: { $lte: cutoff } }).limit(100).toArray()) {
    const exists = await client0.workflow.getHandle(run._id).describe().then(() => true, (error) => !(error instanceof WorkflowNotFoundError))
    if (exists) continue
    const now = new Date()
    await runs.updateOne({ _id: run._id, status: 'cancelling' }, { $set: { status: 'cancelled', finishedAt: now, expiresAt: new Date(now.getTime() + config.runRetentionMs()) } })
    log(`recovery: cancelling run ${run._id} never started; closed as cancelled`)
  }
  {
    const now = new Date()
    const unfinished = await runs.updateMany({ status: 'queued', itemsReady: false, createdAt: { $lte: cutoff } }, { $set: { status: 'skipped', error: 'Admission did not finish storing the run items', finishedAt: now, expiresAt: new Date(now.getTime() + config.runRetentionMs()) } })
    if (unfinished.modifiedCount) log(`recovery: closed ${unfinished.modifiedCount} runs whose admission did not finish`)
  }
  const stale = await runs
    .find({ status: 'queued', itemsReady: { $ne: false }, createdAt: { $lte: cutoff } })
    .sort({ createdAt: 1 })
    .limit(100)
    .toArray()
  if (stale.length === 0) return 0
  const client = await getTemporalClient()
  let restarted = 0
  for (const run of stale) {
    try {
      await client.workflow.getHandle(run._id).describe()
      continue
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) {
        log(`recovery: could not describe ${run._id}: ${(error as Error).message}`)
        continue
      }
    }
    if (run.parentRunId && run.source === 'flow.called' && run.queue && !run.queue.startsWith('flows-background')) {
      const parent = await runs.findOne({ _id: run.parentRunId }, { projection: { status: 1 } })
      if (parent && RUN_CLOSED.includes(parent.status)) {
        const now = new Date()
        await runs.updateOne({ _id: run._id, status: 'queued' }, { $set: { status: 'skipped', error: `The calling run ${parent.status} before this run started`, finishedAt: now, expiresAt: new Date(now.getTime() + config.runRetentionMs()) } })
        log(`recovery: child run ${run._id} skipped because its parent ${parent.status}`)
      }
      continue
    }
    const account = await ensureAccount(run.accountId)
    const outcome = await restartQueued(account, run).catch((error: Error) => `failed: ${error.message}`)
    if (outcome === 'missing') {
      const now = new Date()
      await runs.updateOne({ _id: run._id, status: 'queued' }, { $set: { status: 'skipped', error: 'The flow version of this run no longer exists', finishedAt: now, expiresAt: new Date(now.getTime() + config.runRetentionMs()) } })
    }
    if (outcome === 'started') restarted += 1
    log(`recovery: queued run ${run._id} had no workflow -> ${outcome}`)
  }
  return restarted
}

export function startSchedulePoller(): { stop: () => Promise<void> } {
  let running = true
  let inFlight: Promise<unknown> = Promise.resolve()
  let lastRecovery = 0
  let busy = false
  const timer = setInterval(() => {
    if (!running || busy) return
    busy = true
    inFlight = (async () => {
      await pollSchedules().catch((error) => log(`poll failed: ${(error as Error).message}`))
      if (Date.now() - lastRecovery >= RECOVERY_INTERVAL_MS) {
        lastRecovery = Date.now()
        await recoverQueuedRuns().catch((error) => log(`recovery failed: ${(error as Error).message}`))
      }
    })().finally(() => {
      busy = false
    })
  }, config.schedulePollMs())
  log(`polling every ${config.schedulePollMs()} ms`)
  return {
    stop: async () => {
      running = false
      clearInterval(timer)
      await inFlight
    },
  }
}
