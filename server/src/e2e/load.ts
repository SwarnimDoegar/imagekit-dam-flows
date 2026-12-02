import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { Kafka, logLevel, Partitioners, type PartitionMetadata } from 'kafkajs'
import type { PlanTier } from '../shared/config'
import { getCollections, RUN_CLOSED, type RunDoc } from '../shared/mongo'
import { getTemporalClient } from '../shared/runs'
import { chunk, inChunks, maxOf, mean, minOf, percentile, perSecond, range, round, sleep, table, type Cell } from './helpers'

const API = process.env.API_URL ?? 'http://localhost:3000'
const MEDIA = process.env.MEDIA_URL ?? 'http://localhost:3100'
const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'local-service-token'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'local-admin-token'
const KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(',')
const FILE_EVENTS_TOPIC = process.env.FILE_EVENTS_TOPIC ?? 'dam-flows.file-events'
const SAMPLE_IMAGE = 'https://ik.imagekit.io/demo/default-image.jpg'
const CACHE_SETTLE_MS = Number(process.env.CACHE_SETTLE_MS ?? 3500)
const ENGINE_REPLICAS = Number(process.env.ENGINE_REPLICAS ?? 2)
const ONDEMAND_ACTIVITY_SLOTS = Number(process.env.ONDEMAND_ACTIVITY_SLOTS ?? 20)
const EVENT_ACTIVITY_SLOTS = Number(process.env.EVENT_ACTIVITY_SLOTS ?? 100)
const BATCH_SIZE = Number(process.env.BATCH_SIZE ?? 20)
const DISPATCH_PER_SECOND_AT_WEIGHT_ONE = 10
const RUNS_PER_HOUR = 20_000
const START_CHUNK = 20

type Caller = { accountId: string; token?: string }
type Account = Caller & { tier: PlanTier; weight: number; connectionId: string; queues: Record<string, string> }
type RunRow = Pick<RunDoc, '_id' | 'flowId' | 'status' | 'queue' | 'createdAt' | 'startedAt' | 'finishedAt' | 'batches' | 'activeMs' | 'itemCount'>
type StartOutcome = { runId?: string; status: number; sentAt: number; returnedAt: number }
type Context = { suffix: string; temporal: Awaited<ReturnType<typeof getTemporalClient>> }
type Verdict = { scenario: string; ok: boolean; threshold: string; detail: string; metrics: Record<string, unknown>; durationMs?: number }

const verdicts: Verdict[] = []

function check(scenario: string, ok: boolean, threshold: string, metrics: Record<string, unknown>, detail = ''): void {
  verdicts.push({ scenario, ok, threshold, detail, metrics })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${scenario}  threshold: ${threshold}${detail ? `  (${detail})` : ''}`)
}

async function call(method: string, url: string, who?: Caller, body?: unknown) {
  const headers: Record<string, string> = body !== undefined ? { 'content-type': 'application/json' } : {}
  if (who) {
    headers.authorization = `Bearer ${who.token ?? SERVICE_TOKEN}`
    headers['x-ik-account-id'] = who.accountId
    headers['x-ik-user-id'] = `load@${who.accountId}.example`
  }
  const response = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await response.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  return { status: response.status, json, bytes: text.length }
}

const api = (method: string, path: string, who?: Caller, body?: unknown) => call(method, `${API}${path}`, who, body)
const media = (method: string, path: string, who: Caller, body?: unknown) => call(method, `${MEDIA}${path}`, who, body)
const admin = (method: string, path: string, body?: unknown) => call(method, `${API}${path}`, { accountId: 'admin', token: ADMIN_TOKEN }, body)

async function waitFor<T>(label: string, fn: () => Promise<T | undefined>, timeoutMs = 120000, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const CLOSED = new Set<string>(RUN_CLOSED)

async function runsOf(accountId: string, flowId?: string): Promise<RunRow[]> {
  const { runs } = await getCollections()
  return runs.find({ accountId, ...(flowId ? { flowId } : {}) }, { projection: { items: 0, trigger: 0 } }).toArray()
}

async function waitForRuns(label: string, accountId: string, flowId: string, count: number, finished: boolean, timeoutMs: number, intervalMs = 500): Promise<RunRow[]> {
  return waitFor(
    `${count} ${finished ? 'finished' : 'admitted'} runs (${label})`,
    async () => {
      const rows = await runsOf(accountId, flowId)
      const matching = finished ? rows.filter((row) => CLOSED.has(row.status)) : rows
      return matching.length >= count ? matching : undefined
    },
    timeoutMs,
    intervalMs,
  )
}

async function waitForRun(who: Caller, runId: string, timeoutMs = 120000): Promise<any> {
  return waitFor(
    `run ${runId}`,
    async () => {
      const run = await api('GET', `/v1/runs/${runId}`, who)
      return CLOSED.has(run.json?.status) ? run.json : undefined
    },
    timeoutMs,
  )
}

async function queuesOf(accountId: string): Promise<Record<string, string>> {
  const me = await api('GET', '/v1/me', { accountId })
  if (me.status !== 200) throw new Error(`Could not read account ${accountId}: ${me.status} ${JSON.stringify(me.json)}`)
  return me.json?.queues ?? {}
}

async function pickAccountId(suffix: string, label: string, sameOndemandShardAs?: string): Promise<string> {
  const base = `load-${label}-${suffix}`
  if (!sameOndemandShardAs) return base
  const wanted = (await queuesOf(sameOndemandShardAs)).ondemand
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt}`
    if ((await queuesOf(candidate)).ondemand === wanted) return candidate
  }
  throw new Error(`Could not find an account id on the same on-demand shard as ${sameOndemandShardAs}`)
}

async function account(accountId: string, tier: PlanTier, weight?: number): Promise<Account> {
  const who: Caller = { accountId }
  const plan = await admin('PUT', `/internal/accounts/${accountId}/plan`, { tier, weight, runsPerHour: RUNS_PER_HOUR })
  if (plan.status !== 200) throw new Error(`Plan update failed for ${accountId}: ${plan.status} ${JSON.stringify(plan.json)}`)
  const connection = await api('POST', '/v1/connections', who, { name: 'echo', piece: 'echo-auth', values: { secret_text: `secret-${accountId}` } })
  if (connection.status !== 200) throw new Error(`Connection create failed for ${accountId}: ${connection.status} ${JSON.stringify(connection.json)}`)
  return { ...who, tier, weight: plan.json?.plan?.weight, connectionId: connection.json._id, queues: await queuesOf(accountId) }
}

async function createFlow(who: Caller, body: unknown): Promise<any> {
  const response = await api('POST', '/v1/flows', who, body)
  if (response.status !== 200) throw new Error(`Flow create failed: ${response.status} ${JSON.stringify(response.json)}`)
  return response.json
}

const delayStep = (name: string, connectionId: string, ms: number) => ({ kind: 'piece', name, piece: 'echo-auth', action: 'delay', connectionId, input: { ms, label: name } })
const manualTrigger = (needsFiles: boolean) => ({ type: 'manual', needsFiles, inputs: [] })
const uploadTrigger = (folder: string) => ({ type: 'file.uploaded', folder, fileKinds: ['image'] })
const scheduleTrigger = () => ({ type: 'schedule', schedule: { every: 'day', at: `${String((new Date().getUTCHours() + 12) % 24).padStart(2, '0')}:00` }, timezone: 'UTC' })

const delayFlow = (who: Account, name: string, ms: number, trigger: unknown, steps = 1) =>
  createFlow(who, { name, trigger, steps: range(steps).map((index) => delayStep(`delay${index + 1}`, who.connectionId, ms)) })

async function startRun(who: Caller, flowId: string, body: Record<string, unknown> = {}): Promise<StartOutcome> {
  const sentAt = Date.now()
  const response = await api('POST', `/v1/flows/${flowId}/run`, who, { ...body, requestId: randomUUID() })
  return { runId: response.status === 202 ? response.json?.runId : undefined, status: response.status, sentAt, returnedAt: Date.now() }
}

const startRuns = (who: Caller, flowId: string, count: number, body: Record<string, unknown> = {}) => inChunks(range(count), START_CHUNK, () => startRun(who, flowId, body))

const accepted = (outcomes: StartOutcome[]) => outcomes.filter((outcome) => outcome.status === 202).length
const rejected = (outcomes: StartOutcome[]) => outcomes.filter((outcome) => outcome.status !== 202).map((outcome) => outcome.status)

async function uploadFiles(who: Caller, folder: string, count: number): Promise<string[]> {
  return inChunks(range(count), START_CHUNK, async (index) => {
    const response = await media('POST', '/v1/files', who, { url: SAMPLE_IMAGE, filePath: `${folder}/file-${index}.jpg` })
    if (response.status !== 201) throw new Error(`Upload failed: ${response.status} ${JSON.stringify(response.json)}`)
    return response.json.fileId as string
  })
}

function fileEvent(accountId: string, folder: string, index: number) {
  const now = new Date().toISOString()
  const name = `event-${index}.jpg`
  return {
    id: randomUUID(),
    type: 'file.created',
    accountId,
    occurredAt: now,
    file: { fileId: randomBytes(12).toString('hex'), name, filePath: `${folder}/${name}`, folder: `${folder}/`, url: SAMPLE_IMAGE, fileType: 'image', tags: [], customMetadata: {}, createdAt: now, updatedAt: now },
  }
}

const startedAtOf = (row: RunRow) => row.startedAt?.getTime()
const finishedAtOf = (row: RunRow) => row.finishedAt?.getTime()
const createdAtOf = (row: RunRow) => row.createdAt.getTime()
const defined = (values: (number | undefined)[]) => values.filter((value): value is number => value !== undefined)
const startWaits = (rows: RunRow[]) => defined(rows.map((row) => (row.startedAt ? row.startedAt.getTime() - createdAtOf(row) : undefined)))
const durations = (rows: RunRow[]) => defined(rows.map((row) => (row.startedAt && row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : undefined)))
const statusCounts = (rows: RunRow[]) => rows.reduce<Record<string, number>>((counts, row) => ({ ...counts, [row.status]: (counts[row.status] ?? 0) + 1 }), {})
const describeStatuses = (rows: RunRow[]) => Object.entries(statusCounts(rows)).map(([status, count]) => `${status} ${count}`).join(', ')

function completion(rows: RunRow[], t0: number) {
  const finished = defined(rows.map(finishedAtOf)).sort((left, right) => left - right)
  const at = (fraction: number) => (finished.length ? finished[Math.ceil(fraction * finished.length) - 1] - t0 : undefined)
  const waits = startWaits(rows)
  return { finished: finished.length, t50: at(0.5), t100: at(1), meanWait: round(mean(waits)), p95Wait: percentile(waits, 95), maxWait: maxOf(waits), firstStart: minOf(defined(rows.map(createdAtOf))) - t0 }
}

function poolUsage(rows: RunRow[], capacity: number) {
  const events: { at: number; delta: number }[] = []
  for (const row of rows) {
    const started = startedAtOf(row)
    const finished = finishedAtOf(row)
    if (started === undefined || finished === undefined) continue
    events.push({ at: started, delta: 1 }, { at: finished, delta: -1 })
  }
  events.sort((left, right) => left.at - right.at || left.delta - right.delta)
  let inFlight = 0
  let peak = 0
  let saturatedMs = 0
  let busyMs = 0
  let previous = events.length ? events[0].at : 0
  for (const event of events) {
    const span = event.at - previous
    if (inFlight >= capacity) saturatedMs += span
    if (inFlight > 0) busyMs += span
    inFlight += event.delta
    peak = Math.max(peak, inFlight)
    previous = event.at
  }
  const windowMs = events.length ? events[events.length - 1].at - events[0].at : 0
  return { capacity, peak, windowMs, saturatedFraction: windowMs ? round(saturatedMs / windowMs) : 0, busyFraction: windowMs ? round(busyMs / windowMs) : 0 }
}

async function countChain(ctx: Context, workflowId: string): Promise<number> {
  let count = 0
  for await (const _execution of ctx.temporal.workflow.list({ query: `WorkflowId = "${workflowId}"` })) count += 1
  return count
}

async function fairness(ctx: Context): Promise<void> {
  const perAccount = 120
  const freeId = await pickAccountId(ctx.suffix, 'free')
  const accounts = [
    await account(freeId, 'free'),
    await account(await pickAccountId(ctx.suffix, 'lite', freeId), 'lite'),
    await account(await pickAccountId(ctx.suffix, 'pro', freeId), 'pro'),
  ]
  const flows = await Promise.all(accounts.map((who) => delayFlow(who, 'fairness delay', 400, manualTrigger(false))))
  const shards = new Set(accounts.map((who) => who.queues.ondemand))
  const plan: { who: Account; flowId: string }[] = []
  for (let index = 0; index < perAccount; index++) accounts.forEach((who, position) => plan.push({ who, flowId: flows[position]._id }))
  const firedAt = Date.now()
  const outcomes = await inChunks(plan, START_CHUNK, ({ who, flowId }) => startRun(who, flowId))
  const firingMs = Date.now() - firedAt
  const rows = await Promise.all(accounts.map((who, index) => waitForRuns(who.tier, who.accountId, flows[index]._id, accepted(outcomes.filter((_, position) => plan[position].who === who)), true, 300_000)))
  const all = rows.flat()
  const t0 = minOf(all.map(createdAtOf))
  const summaries = accounts.map((who, index) => ({ who, outcomes: outcomes.filter((_, position) => plan[position].who === who), ...completion(rows[index], t0) }))
  const order = [...summaries].sort((left, right) => (left.t100 ?? Number.POSITIVE_INFINITY) - (right.t100 ?? Number.POSITIVE_INFINITY)).map((summary) => summary.who.tier)
  const windowMs = maxOf(defined(all.map(finishedAtOf))) - t0
  const capacity = ONDEMAND_ACTIVITY_SLOTS * ENGINE_REPLICAS
  const pool = poolUsage(all, capacity)
  table(
    `fairness: ${perAccount} x delay(400 ms) per account on ${[...shards].join(', ')}`,
    ['account', 'tier', 'weight', 'accepted', 'rejected', 'first start (ms)', '50% done (ms)', '100% done (ms)', 'mean wait (ms)', 'p95 wait (ms)', 'max wait (ms)', 'statuses'],
    summaries.map((summary) => [summary.who.accountId, summary.who.tier, summary.who.weight, accepted(summary.outcomes), rejected(summary.outcomes).length, summary.firstStart, summary.t50, summary.t100, summary.meanWait, summary.p95Wait, summary.maxWait, describeStatuses(rows[accounts.indexOf(summary.who)])]),
  )
  table(
    'fairness: pool',
    ['metric', 'value'],
    [
      ['start requests issued in (ms)', firingMs],
      ['completion order', order.join(' > ')],
      ['throughput (runs per second)', perSecond(all.filter((row) => CLOSED.has(row.status)).length, windowMs)],
      ['window first start to last finish (ms)', windowMs],
      ['on-demand activity capacity (slots x replicas)', capacity],
      ['peak runs in flight', pool.peak],
      ['fraction of window at capacity', pool.saturatedFraction],
      ['fraction of window with any run in flight', pool.busyFraction],
    ],
  )
  const byTier = Object.fromEntries(summaries.map((summary) => [summary.who.tier, summary.t100 ?? Number.POSITIVE_INFINITY]))
  const ok = order.join(',') === 'pro,lite,free' && byTier.free === maxOf(Object.values(byTier)) && summaries.every((summary) => summary.finished === accepted(summary.outcomes))
  check(
    'fairness',
    ok,
    'completion order pro before lite before free, free completion time is the longest, every accepted run finished',
    { order, shards: [...shards], firingMs, windowMs, throughputPerSecond: perSecond(all.length, windowMs), pool, accounts: summaries.map(({ who, outcomes: starts, ...rest }) => ({ accountId: who.accountId, tier: who.tier, weight: who.weight, accepted: accepted(starts), rejected: rejected(starts), ...rest })) },
    `order ${order.join(' > ')}, t100 pro ${byTier.pro} ms, lite ${byTier.lite} ms, free ${byTier.free} ms`,
  )
}

async function newcomer(ctx: Context): Promise<void> {
  const heavyCount = 300
  const lightCount = 5
  const heavy = await account(await pickAccountId(ctx.suffix, 'heavy'), 'pro')
  const light = await account(await pickAccountId(ctx.suffix, 'light', heavy.accountId), 'free')
  const heavyFlow = await delayFlow(heavy, 'newcomer heavy', 1000, manualTrigger(false))
  const lightFlow = await delayFlow(light, 'newcomer light', 1000, manualTrigger(false))
  const heavyFiredAt = Date.now()
  const heavyStarts = startRuns(heavy, heavyFlow._id, heavyCount)
  await sleep(3000)
  const backlog = statusCounts(await runsOf(heavy.accountId, heavyFlow._id))
  const lightFiredAt = Date.now()
  const lightOutcomes = await startRuns(light, lightFlow._id, lightCount)
  const heavyOutcomes = await heavyStarts
  const lightRows = await waitForRuns('LIGHT', light.accountId, lightFlow._id, accepted(lightOutcomes), true, 120_000)
  const lightT0 = minOf(lightRows.map(createdAtOf))
  const lightStats = completion(lightRows, lightT0)
  const firstCompletionMs = minOf(defined(lightRows.map(finishedAtOf))) - lightT0
  const heavyRows = await waitForRuns('HEAVY', heavy.accountId, heavyFlow._id, accepted(heavyOutcomes), true, 300_000)
  const heavyT0 = minOf(heavyRows.map(createdAtOf))
  const heavyStats = completion(heavyRows, heavyT0)
  table(
    `newcomer: LIGHT runs started ${lightFiredAt - heavyFiredAt} ms after HEAVY began (${heavy.queues.ondemand})`,
    ['run', 'queued at (ms)', 'start latency (ms)', 'duration (ms)', 'finished at (ms)', 'status'],
    lightRows.map((row) => [row._id.slice(-12), createdAtOf(row) - lightT0, row.startedAt ? row.startedAt.getTime() - createdAtOf(row) : undefined, row.startedAt && row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : undefined, row.finishedAt ? row.finishedAt.getTime() - lightT0 : undefined, row.status]),
  )
  table(
    'newcomer: summary',
    ['metric', 'value'],
    [
      ['HEAVY runs accepted', accepted(heavyOutcomes)],
      ['HEAVY backlog when LIGHT started', Object.entries(backlog).map(([status, count]) => `${status} ${count}`).join(', ') || 'none'],
      ['LIGHT runs accepted', accepted(lightOutcomes)],
      ['LIGHT max start latency (ms)', lightStats.maxWait],
      ['LIGHT mean start latency (ms)', lightStats.meanWait],
      ['LIGHT first completion (ms)', firstCompletionMs],
      ['LIGHT all done (ms)', lightStats.t100],
      ['HEAVY mean start latency (ms)', heavyStats.meanWait],
      ['HEAVY all done (ms)', heavyStats.t100],
      ['HEAVY throughput (runs per second)', perSecond(heavyStats.finished, heavyStats.t100 ?? 0)],
    ],
  )
  const bound = 3000
  const ok = accepted(lightOutcomes) === lightCount && lightRows.length === lightCount && lightStats.maxWait <= bound && lightRows.every((row) => row.status === 'succeeded')
  check(
    'newcomer',
    ok,
    `every LIGHT run starts within ${bound} ms behind a ${heavyCount}-run pro backlog (design bound: one batch duration, 1000 ms)`,
    { heavy: { accountId: heavy.accountId, accepted: accepted(heavyOutcomes), rejected: rejected(heavyOutcomes), backlogAtLightStart: backlog, ...heavyStats }, light: { accountId: light.accountId, accepted: accepted(lightOutcomes), rejected: rejected(lightOutcomes), firstCompletionMs, ...lightStats }, lightOffsetMs: lightFiredAt - heavyFiredAt },
    `LIGHT max start latency ${lightStats.maxWait} ms, first completion ${firstCompletionMs} ms`,
  )
}

async function ondemandIsolation(ctx: Context): Promise<void> {
  const eventCount = 400
  const manualCount = 5
  const x = await account(await pickAccountId(ctx.suffix, 'x'), 'pro')
  const y = await account(await pickAccountId(ctx.suffix, 'y'), 'free')
  const folder = `/load-${ctx.suffix}-x`
  const xFlow = await createFlow(x, { name: 'isolation upload', trigger: uploadTrigger(`${folder}/`), steps: [delayStep('delay1', x.connectionId, 500)] })
  const yFlow = await delayFlow(y, 'isolation manual', 300, manualTrigger(false))
  await sleep(CACHE_SETTLE_MS)
  const uploadsAt = Date.now()
  await uploadFiles(x, folder, eventCount)
  const uploadsMs = Date.now() - uploadsAt
  const admitted = await waitForRuns('X admitted', x.accountId, xFlow._id, Math.min(100, eventCount), false, 120_000, 250)
  const backlog = statusCounts(admitted)
  const yFiredAt = Date.now()
  const yOutcomes = await startRuns(y, yFlow._id, manualCount)
  const yRows = await waitForRuns('Y manual', y.accountId, yFlow._id, accepted(yOutcomes), true, 120_000)
  const yT0 = minOf(yRows.map(createdAtOf))
  const yStats = completion(yRows, yT0)
  const xRows = await waitForRuns('X events', x.accountId, xFlow._id, eventCount, true, 300_000)
  const xT0 = minOf(xRows.map(createdAtOf))
  const xStats = completion(xRows, xT0)
  const xAdmissionMs = maxOf(xRows.map(createdAtOf)) - xT0
  const eventCapacity = EVENT_ACTIVITY_SLOTS * ENGINE_REPLICAS
  const xPool = poolUsage(xRows, eventCapacity)
  table(
    `ondemand-isolation: Y manual runs while ${eventCount} X event runs fill ${x.queues.event}`,
    ['run', 'queue', 'start latency (ms)', 'duration (ms)', 'status'],
    yRows.map((row) => [row._id.slice(-12), row.queue, row.startedAt ? row.startedAt.getTime() - createdAtOf(row) : undefined, row.startedAt && row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : undefined, row.status]),
  )
  table(
    'ondemand-isolation: event backlog',
    ['metric', 'value'],
    [
      ['uploads posted in (ms)', uploadsMs],
      ['X runs admitted when Y started', Object.entries(backlog).map(([status, count]) => `${status} ${count}`).join(', ')],
      ['Y fired (ms after uploads began)', yFiredAt - uploadsAt],
      ['Y max start latency (ms)', yStats.maxWait],
      ['Y mean start latency (ms)', yStats.meanWait],
      ['X runs finished', xStats.finished],
      ['X admission span first to last createdAt (ms)', xAdmissionMs],
      ['X mean start latency (ms)', xStats.meanWait],
      ['X backlog drain first createdAt to last finish (ms)', xStats.t100],
      ['X throughput (runs per second)', perSecond(xStats.finished, xStats.t100 ?? 0)],
      ['event activity capacity (slots x replicas)', eventCapacity],
      ['X peak runs in flight', xPool.peak],
      ['X fraction of window at capacity', xPool.saturatedFraction],
    ],
  )
  const bound = 2000
  const ok = accepted(yOutcomes) === manualCount && yRows.length === manualCount && yStats.maxWait <= bound && yRows.every((row) => row.queue.startsWith('flows-ondemand-') && row.status === 'succeeded') && xRows.every((row) => !row.queue.startsWith('flows-ondemand-'))
  check(
    'ondemand-isolation',
    ok,
    `every Y manual run starts within ${bound} ms on the on-demand family while ${eventCount} event runs occupy the event family`,
    { x: { accountId: x.accountId, queue: x.queues.event, uploadsMs, admissionMs: xAdmissionMs, drainMs: xStats.t100, backlogAtYStart: backlog, pool: xPool, ...xStats }, y: { accountId: y.accountId, queue: y.queues.ondemand, accepted: accepted(yOutcomes), rejected: rejected(yOutcomes), ...yStats } },
    `Y max start latency ${yStats.maxWait} ms, X drained in ${xStats.t100} ms`,
  )
}

async function rateLimit(ctx: Context): Promise<void> {
  const fileCount = 60
  const runCount = 25
  const who = await account(await pickAccountId(ctx.suffix, 'ratelimit'), 'free')
  const flow = await createFlow(who, { name: 'rate limit', trigger: manualTrigger(true), steps: [{ kind: 'piece', name: 'delay1', piece: 'echo-auth', action: 'delay', connectionId: who.connectionId, input: { ms: 50 } }] })
  const fileIds = await uploadFiles(who, `/load-${ctx.suffix}-rate`, fileCount)
  const limit = DISPATCH_PER_SECOND_AT_WEIGHT_ONE * who.weight
  const allowed = round(limit * 1.2)
  const single = await startRun(who, flow._id, { fileIds })
  if (!single.runId) throw new Error(`Single run was not accepted: ${single.status}`)
  const singleRun = await waitForRun(who, single.runId, 120_000)
  const singleCreatedAt = Date.parse(singleRun.createdAt)
  const singleStartedAt = Date.parse(singleRun.startedAt)
  const singleFinishedAt = Date.parse(singleRun.finishedAt)
  const singleTotalMs = singleFinishedAt - singleCreatedAt
  const singleRate = perSecond(singleRun.batches, singleTotalMs)
  const manyOutcomes = await startRuns(who, flow._id, runCount, { fileIds })
  const manyRows = await waitForRuns('25 runs', who.accountId, flow._id, accepted(manyOutcomes) + 1, true, 300_000)
  const many = manyRows.filter((row) => row._id !== single.runId)
  const manyT0 = minOf(many.map(createdAtOf))
  const manyWindowMs = maxOf(defined(many.map(finishedAtOf))) - manyT0
  const manyBatches = many.reduce((sum, row) => sum + row.batches, 0)
  const manyRate = perSecond(manyBatches, manyWindowMs)
  const manyStats = completion(many, manyT0)
  table(
    `rate-limit: free account (weight ${who.weight}), per-key limit ${limit} activity tasks per second`,
    ['variant', 'runs', 'items', 'batches', 'total (ms)', 'batches per second', 'capped (<= limit x 1.2)', 'mean start wait (ms)', 'statuses'],
    [
      ['1 run x 60 files', 1, singleRun.itemCount, singleRun.batches, singleTotalMs, singleRate, singleRate <= allowed ? 'yes' : 'no', singleStartedAt - singleCreatedAt, singleRun.status],
      [`${runCount} runs x 60 files`, many.length, many.reduce((sum, row) => sum + row.itemCount, 0), manyBatches, manyWindowMs, manyRate, manyRate <= allowed ? 'yes' : 'no', manyStats.meanWait, describeStatuses(many)],
    ],
  )
  table(
    'rate-limit: detail',
    ['metric', 'value'],
    [
      ['single run active time (ms)', singleRun.activeMs],
      ['single run started to finished (ms)', singleFinishedAt - singleStartedAt],
      ['expected batches per run', Math.ceil(fileCount / BATCH_SIZE)],
      ['25-run variant p95 start wait (ms)', manyStats.p95Wait],
      ['25-run variant max start wait (ms)', manyStats.maxWait],
      ['25-run variant mean run duration (ms)', round(mean(durations(many)))],
      ['uncapped estimate for 25-run variant (ms)', Math.ceil((manyBatches * 50) / (ONDEMAND_ACTIVITY_SLOTS * ENGINE_REPLICAS)) + 50],
    ],
  )
  const ok = singleRun.status === 'succeeded' && singleRun.batches >= Math.ceil(fileCount / BATCH_SIZE) && many.length === runCount && many.every((row) => row.status === 'succeeded') && manyRate <= allowed
  check(
    'rate-limit',
    ok,
    `${runCount}-run variant observes at most ${allowed} batches per second (${limit} per second at weight ${who.weight} plus 20 percent), single run has ${Math.ceil(fileCount / BATCH_SIZE)} batches, all runs succeed`,
    { accountId: who.accountId, weight: who.weight, limitPerSecond: limit, single: { runId: single.runId, batches: singleRun.batches, totalMs: singleTotalMs, ratePerSecond: singleRate, capped: singleRate <= allowed, status: singleRun.status }, many: { runs: many.length, batches: manyBatches, windowMs: manyWindowMs, ratePerSecond: manyRate, capped: manyRate <= allowed, rejected: rejected(manyOutcomes), ...manyStats } },
    `single ${singleRate} batches per second, ${runCount} runs ${manyRate} batches per second`,
  )
}

async function scheduleRace(ctx: Context): Promise<void> {
  const flowCount = 20
  const settleMs = 15_000
  const who = await account(await pickAccountId(ctx.suffix, 'schedule'), 'pro')
  const flows = await inChunks(range(flowCount), 10, (index) => createFlow(who, { name: `schedule ${index}`, trigger: scheduleTrigger(), steps: [delayStep('delay1', who.connectionId, 100)] }))
  const firedAt = Date.now()
  const fired = await Promise.all(flows.map((flow) => admin('POST', `/internal/flows/${flow._id}/fire`)))
  const fireMs = Date.now() - firedAt
  await sleep(settleMs)
  const rows = await runsOf(who.accountId)
  const perFlow = flows.map((flow) => rows.filter((row) => row.flowId === flow._id))
  const counts = perFlow.map((flowRows) => flowRows.length)
  const histogram = counts.reduce<Record<string, number>>((acc, count) => ({ ...acc, [count]: (acc[count] ?? 0) + 1 }), {})
  const firstRuns = perFlow.map((flowRows) => flowRows[0]).filter((row): row is RunRow => row !== undefined)
  const latencies = firstRuns.map((row) => createdAtOf(row) - firedAt)
  table(
    `schedule-race: ${flowCount} schedules fired at once, checked after ${settleMs} ms`,
    ['metric', 'value'],
    [
      ['fire requests accepted', fired.filter((response) => response.status === 200).length],
      ['fire requests issued in (ms)', fireMs],
      ['flows with 0 runs', counts.filter((count) => count === 0).length],
      ['flows with 1 run', counts.filter((count) => count === 1).length],
      ['flows with more than 1 run', counts.filter((count) => count > 1).length],
      ['runs per flow histogram', Object.entries(histogram).map(([count, flowsWithCount]) => `${count} run(s): ${flowsWithCount} flow(s)`).join(', ')],
      ['run statuses', describeStatuses(rows)],
      ['fire to createdAt min (ms)', minOf(latencies)],
      ['fire to createdAt max (ms)', maxOf(latencies)],
      ['mean start wait (ms)', round(mean(startWaits(rows)))],
    ],
  )
  const ok = fired.every((response) => response.status === 200) && counts.length === flowCount && counts.every((count) => count === 1)
  check(
    'schedule-race',
    ok,
    `every one of ${flowCount} due schedules produces exactly one run across ${ENGINE_REPLICAS} engine replicas`,
    { accountId: who.accountId, flows: flowCount, histogram, counts, statuses: statusCounts(rows), fireToCreatedMs: { min: minOf(latencies), max: maxOf(latencies) } },
    `${counts.filter((count) => count === 1).length}/${flowCount} flows have exactly one run`,
  )
}

async function fileEventProducer() {
  const kafka = new Kafka({ clientId: 'dam-flows-load', brokers: KAFKA_BROKERS, logLevel: logLevel.NOTHING })
  const producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner })
  await producer.connect()
  return { kafka, producer }
}

async function duplicateEvents(ctx: Context): Promise<void> {
  const burstCount = 500
  const who = await account(await pickAccountId(ctx.suffix, 'events'), 'pro')
  const dupFolder = `/load-${ctx.suffix}-dup`
  const burstFolder = `/load-${ctx.suffix}-burst`
  const dupFlow = await createFlow(who, { name: 'duplicate event', trigger: uploadTrigger(`${dupFolder}/`), steps: [delayStep('delay1', who.connectionId, 100)] })
  const burstFlow = await createFlow(who, { name: 'event burst', trigger: uploadTrigger(`${burstFolder}/`), steps: [delayStep('delay1', who.connectionId, 100)] })
  await sleep(CACHE_SETTLE_MS)
  const { producer } = await fileEventProducer()
  try {
    const event = fileEvent(who.accountId, dupFolder, 0)
    const value = JSON.stringify(event)
    await producer.send({ topic: FILE_EVENTS_TOPIC, messages: [{ key: who.accountId, value }] })
    await producer.send({ topic: FILE_EVENTS_TOPIC, messages: [{ key: who.accountId, value }] })
    await sleep(10_000)
    const dupRows = await runsOf(who.accountId, dupFlow._id)
    const events = range(burstCount).map((index) => fileEvent(who.accountId, burstFolder, index))
    const sentAt = Date.now()
    for (const batch of chunk(events, 100)) {
      await producer.send({ topic: FILE_EVENTS_TOPIC, messages: batch.map((item) => ({ key: who.accountId, value: JSON.stringify(item) })) })
    }
    const sendMs = Date.now() - sentAt
    await waitForRuns('burst admitted', who.accountId, burstFlow._id, burstCount, false, 300_000, 250)
    const existMs = Date.now() - sentAt
    const burstRows = await waitForRuns('burst finished', who.accountId, burstFlow._id, burstCount, true, 300_000, 250)
    const doneMs = Date.now() - sentAt
    const burstT0 = minOf(burstRows.map(createdAtOf))
    const burstStats = completion(burstRows, burstT0)
    const admissionMs = maxOf(burstRows.map(createdAtOf)) - burstT0
    const pool = poolUsage(burstRows, EVENT_ACTIVITY_SLOTS * ENGINE_REPLICAS)
    table(
      'duplicate-events: same event id produced twice',
      ['metric', 'value'],
      [
        ['event id', event.id],
        ['runs for the flow after 10 s', dupRows.length],
        ['run ids', dupRows.map((row) => row._id).join(', ') || 'none'],
        ['run statuses', describeStatuses(dupRows) || 'none'],
      ],
    )
    table(
      `duplicate-events: burst of ${burstCount} distinct events on ${who.queues.event}`,
      ['metric', 'value'],
      [
        ['produced in (ms)', sendMs],
        ['all runs exist after (ms, observed)', existMs],
        ['all runs finished after (ms, observed)', doneMs],
        ['admission span first to last createdAt (ms)', admissionMs],
        ['admission rate (runs per second)', perSecond(burstRows.length, admissionMs)],
        ['mean start wait (ms)', burstStats.meanWait],
        ['p95 start wait (ms)', burstStats.p95Wait],
        ['completion throughput (runs per second)', perSecond(burstStats.finished, burstStats.t100 ?? 0)],
        ['peak runs in flight', pool.peak],
        ['fraction of window at event capacity', pool.saturatedFraction],
        ['run statuses', describeStatuses(burstRows)],
      ],
    )
    const ok = dupRows.length === 1 && burstRows.length === burstCount && burstRows.every((row) => row.status === 'succeeded')
    check(
      'duplicate-events',
      ok,
      `the same event id twice yields exactly 1 run after 10 s; ${burstCount} distinct events yield ${burstCount} succeeded runs`,
      { accountId: who.accountId, duplicate: { eventId: event.id, runs: dupRows.length, statuses: statusCounts(dupRows) }, burst: { count: burstCount, sendMs, existMs, doneMs, admissionMs, admissionPerSecond: perSecond(burstRows.length, admissionMs), pool, statuses: statusCounts(burstRows), ...burstStats } },
      `duplicate produced ${dupRows.length} run(s), burst admitted in ${existMs} ms and finished in ${doneMs} ms`,
    )
  } finally {
    await producer.disconnect()
  }
}

async function continueAsNew(ctx: Context): Promise<void> {
  const fileCount = 150
  const stepCount = 3
  const who = await account(await pickAccountId(ctx.suffix, 'chain'), 'pro')
  const flow = await delayFlow(who, 'continue as new', 20, manualTrigger(true), stepCount)
  const fileIds = await uploadFiles(who, `/load-${ctx.suffix}-chain`, fileCount)
  const started = await startRun(who, flow._id, { fileIds })
  if (!started.runId) throw new Error(`Run was not accepted: ${started.status}`)
  const run = await waitForRun(who, started.runId, 300_000)
  const expectedBatches = Math.ceil(fileCount / BATCH_SIZE) * stepCount
  let executions = 0
  for (let attempt = 0; attempt < 10 && executions < 2; attempt++) {
    executions = await countChain(ctx, run._id)
    if (executions < 2) await sleep(1000)
  }
  const totalMs = Date.parse(run.finishedAt) - Date.parse(run.createdAt)
  const stepsRecorded = Array.isArray(run.steps) ? run.steps.length : 0
  table(
    `continue-as-new: 1 run x ${fileCount} files x ${stepCount} delay(20 ms) steps`,
    ['metric', 'value'],
    [
      ['status', run.status],
      ['items', run.itemCount],
      ['batches', run.batches],
      ['expected batches', expectedBatches],
      ['Temporal executions in chain', executions],
      ['step records written', stepsRecorded],
      ['active time (ms)', run.activeMs],
      ['created to finished (ms)', totalMs],
      ['batches per second', perSecond(run.batches, totalMs)],
      ['error', run.error ?? ''],
    ],
  )
  const ok = run.status === 'succeeded' && run.batches >= expectedBatches && stepsRecorded === fileCount * stepCount && executions > 1
  check(
    'continue-as-new',
    ok,
    `run succeeds with at least ${expectedBatches} batches (retries after outbound waits add more), every item record written, and more than one Temporal execution in the chain`,
    { accountId: who.accountId, runId: run._id, status: run.status, batches: run.batches, expectedBatches, executions, stepsRecorded, activeMs: run.activeMs, totalMs, error: run.error },
    `${run.status}, ${run.batches} batches, ${executions} executions`,
  )
}

const THROUGHPUT_RATES = (process.env.THROUGHPUT_RATES || '5,10,20,40,80').split(',').map(Number).filter((rate) => Number.isInteger(rate) && rate > 0)
const THROUGHPUT_STAGE_SECONDS = Number(process.env.THROUGHPUT_STAGE_SECONDS || 60)
const THROUGHPUT_ACCOUNTS = Number(process.env.THROUGHPUT_ACCOUNTS || 10)
const THROUGHPUT_CALL_MS = Number(process.env.THROUGHPUT_CALL_MS || 200)
const THROUGHPUT_DRAIN_MS = Math.max(600_000, THROUGHPUT_STAGE_SECONDS * 10_000)
const THROUGHPUT_KEPT_UP_DRAIN_MS = Math.max(5000, THROUGHPUT_STAGE_SECONDS * 100)
const IDLE_BASELINE_MS = 10_000

const throughputSteps = (connectionId: string) => [
  { kind: 'piece', name: 'slug', piece: 'text-helper', action: 'slugify', input: { text: '{{item.file.name}}' } },
  { kind: 'piece', name: 'call', piece: 'echo-auth', action: 'delay', connectionId, input: { ms: THROUGHPUT_CALL_MS, label: '{{steps.slug.output}}' } },
  { kind: 'piece', name: 'payload', piece: 'echo-auth', action: 'generate', connectionId, input: { kilobytes: 2, seed: '{{steps.slug.output}}' } },
  {
    kind: 'branch',
    name: 'isJpg',
    condition: { left: '{{item.file.name}}', operator: 'contains', right: '.jpg' },
    then: [{ kind: 'piece', name: 'note', piece: 'text-helper', action: 'concat', input: { texts: ['processed', '{{steps.call.output.label}}'], separator: ': ' } }],
    else: [],
  },
]

type OpCounters = Record<'insert' | 'query' | 'update' | 'delete' | 'getmore' | 'command', number>
const OP_KINDS = ['insert', 'update', 'query', 'command'] as const

async function opcounters(): Promise<OpCounters> {
  const { db } = await getCollections()
  return (await db.admin().serverStatus()).opcounters as OpCounters
}

async function eventPartitionCount(kafka: Kafka): Promise<number> {
  const admin = kafka.admin()
  await admin.connect()
  try {
    const { topics } = await admin.fetchTopicMetadata({ topics: [FILE_EVENTS_TOPIC] })
    if (!topics[0]?.partitions.length) throw new Error(`Topic ${FILE_EVENTS_TOPIC} has no partitions`)
    return topics[0].partitions.length
  } finally {
    await admin.disconnect()
  }
}

const eventPartitionOf = (key: string, partitions: number) =>
  Partitioners.DefaultPartitioner()({ topic: FILE_EVENTS_TOPIC, partitionMetadata: range(partitions).map((partitionId) => ({ partitionId, leader: 0 }) as PartitionMetadata), message: { key, value: null } })

function accountIdOnPartition(suffix: string, label: string, partition: number, partitions: number): string {
  const base = `load-${label}-${suffix}`
  for (let attempt = 0; attempt < Math.max(64, partitions * 32); attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt}`
    if (eventPartitionOf(candidate, partitions) === partition) return candidate
  }
  throw new Error(`Could not find an account id on event partition ${partition}`)
}

const spread = (values: number[]) => ({ p50: percentile(values, 50), p95: percentile(values, 95), max: maxOf(values) })

async function throughput(ctx: Context): Promise<void> {
  const { kafka, producer } = await fileEventProducer()
  const stages: Record<string, unknown>[] = []
  const rows: Cell[][] = []
  let failedRuns = 0
  let unfinishedRuns = 0
  let sustained = 0
  let capacity = 0
  try {
    const partitions = await eventPartitionCount(kafka)
    const accounts: Account[] = []
    for (let index = 0; index < THROUGHPUT_ACCOUNTS; index++) accounts.push(await account(accountIdOnPartition(ctx.suffix, `perf${index}`, index % partitions, partitions), 'pro'))
    const folder = `/load-${ctx.suffix}-perf`
    const flows = await Promise.all(accounts.map((who) => createFlow(who, { name: 'throughput', trigger: uploadTrigger(`${folder}/`), steps: throughputSteps(who.connectionId) })))
    const flowIds = flows.map((flow) => flow._id as string)
    await sleep(CACHE_SETTLE_MS)
    const { runs } = await getCollections()
    const idleBefore = await opcounters()
    await sleep(IDLE_BASELINE_MS)
    const idleAfter = await opcounters()
    const idlePerSecond = Object.fromEntries(OP_KINDS.map((kind) => [kind, (idleAfter[kind] - idleBefore[kind]) / (IDLE_BASELINE_MS / 1000)])) as Record<(typeof OP_KINDS)[number], number>
    console.log(`throughput: ${accounts.length} accounts over ${partitions} event partitions; idle Mongo ops per second ${JSON.stringify(idlePerSecond)}`)
    let eventIndex = 0
    for (const rate of THROUGHPUT_RATES) {
      const target = rate * THROUGHPUT_STAGE_SECONDS
      const sentAt = new Map<string, number>()
      const opsBefore = await opcounters()
      const stageStart = new Date()
      console.log(`throughput: ${rate} events per second from ${stageStart.toISOString()}`)
      const firstSend = Date.now()
      while (sentAt.size < target) {
        const due = Math.min(target, Math.floor(((Date.now() - firstSend) / 1000) * rate))
        if (due > sentAt.size) {
          const events = range(due - sentAt.size).map(() => {
            const who = accounts[eventIndex % accounts.length]
            return fileEvent(who.accountId, folder, eventIndex++)
          })
          const at = Date.now()
          await producer.send({ topic: FILE_EVENTS_TOPIC, messages: events.map((event) => ({ key: event.accountId, value: JSON.stringify(event) })) })
          for (const event of events) sentAt.set(event.id, at)
        }
        if (sentAt.size < target) await sleep(50)
      }
      const lastSend = Date.now()
      const deadline = lastSend + THROUGHPUT_DRAIN_MS
      while (Date.now() < deadline) {
        if ((await runs.countDocuments({ flowId: { $in: flowIds }, createdAt: { $gte: stageStart }, status: { $in: RUN_CLOSED } })) >= target) break
        await sleep(1000)
      }
      const opsAfter = await opcounters()
      const stageSeconds = (Date.now() - stageStart.getTime()) / 1000
      const docs = (await runs
        .find({ flowId: { $in: flowIds }, createdAt: { $gte: stageStart } }, { projection: { createdAt: 1, startedAt: 1, finishedAt: 1, status: 1, error: 1, 'trigger.event.id': 1 } })
        .toArray()) as (RunRow & Pick<RunDoc, 'error' | 'trigger'>)[]
      const sent = (doc: (typeof docs)[number]) => sentAt.get((doc.trigger as { event?: { id?: string } })?.event?.id ?? '')
      const admission = defined(docs.map((doc) => (sent(doc) === undefined ? undefined : createdAtOf(doc) - sent(doc)!)))
      const endToEnd = defined(docs.map((doc) => (doc.finishedAt && sent(doc) !== undefined ? finishedAtOf(doc)! - sent(doc)! : undefined)))
      const finished = defined(docs.map(finishedAtOf))
      const lastFinish = maxOf(finished)
      const statuses = statusCounts(docs)
      const succeeded = statuses.succeeded ?? 0
      const closed = docs.filter((doc) => CLOSED.has(doc.status)).length
      const failed = closed - succeeded
      const unfinished = target - closed
      const drainMs = finished.length ? lastFinish - lastSend : undefined
      const produceRatePerSecond = perSecond(sentAt.size, lastSend - firstSend)
      const completedPerSecond = perSecond(succeeded, (unfinished ? Date.now() : lastFinish) - firstSend)
      const keptUp = failed === 0 && unfinished === 0 && produceRatePerSecond >= rate * 0.95 && drainMs !== undefined && drainMs <= THROUGHPUT_KEPT_UP_DRAIN_MS
      const mongoOpsPerRun = Object.fromEntries(OP_KINDS.map((kind) => [kind, round((opsAfter[kind] - opsBefore[kind] - idlePerSecond[kind] * stageSeconds) / Math.max(docs.length, 1), 1)])) as Record<(typeof OP_KINDS)[number], number>
      const stage = {
        rate,
        produced: sentAt.size,
        produceRatePerSecond,
        admitted: docs.length,
        statuses,
        failed,
        unfinished,
        firstError: docs.find((doc) => CLOSED.has(doc.status) && doc.status !== 'succeeded')?.error,
        admissionMs: spread(admission),
        startWaitMs: spread(startWaits(docs)),
        durationMs: spread(durations(docs)),
        endToEndMs: spread(endToEnd),
        completedPerSecond,
        drainMs,
        keptUp,
        mongoOpsPerRun,
        rawMongoOpsPerSecond: round(OP_KINDS.reduce((sum, kind) => sum + opsAfter[kind] - opsBefore[kind], 0) / stageSeconds, 1),
        window: { from: stageStart.toISOString(), to: new Date().toISOString() },
      }
      stages.push(stage)
      console.log(`throughput: ${rate}/s done, ${JSON.stringify(stage)}`)
      rows.push([rate, stage.produced, stage.produceRatePerSecond, succeeded, failed, unfinished, stage.admissionMs.p50, stage.admissionMs.p95, stage.startWaitMs.p50, stage.startWaitMs.p95, stage.durationMs.p50, stage.durationMs.p95, stage.endToEndMs.p95, stage.endToEndMs.max, completedPerSecond, drainMs, keptUp ? 'yes' : 'no', OP_KINDS.map((kind) => mongoOpsPerRun[kind]).join('/')])
      failedRuns += failed
      unfinishedRuns += unfinished
      capacity = Math.max(capacity, completedPerSecond)
      if (!keptUp) break
      sustained = rate
      await sleep(CACHE_SETTLE_MS)
    }
  } finally {
    await producer.disconnect()
  }
  table(
    `throughput: ${THROUGHPUT_ACCOUNTS} accounts, file.uploaded events, flow of slugify, ${THROUGHPUT_CALL_MS} ms connector call, 2 KB output and a branch, ${THROUGHPUT_STAGE_SECONDS} s per rate`,
    ['events/s', 'produced', 'produced/s', 'succeeded', 'failed', 'unfinished', 'admit p50 ms', 'admit p95 ms', 'start wait p50 ms', 'start wait p95 ms', 'run p50 ms', 'run p95 ms', 'e2e p95 ms', 'e2e max ms', 'done/s', 'drain ms', 'kept up', 'mongo ins/upd/query/cmd per run'],
    rows,
  )
  check(
    'throughput',
    failedRuns === 0 && sustained > 0,
    `no run fails; a rate is kept up when every run succeeds and the last one finishes within ${THROUGHPUT_KEPT_UP_DRAIN_MS} ms of the last event`,
    { stages, sustainedRate: sustained, capacityPerSecond: capacity, unfinishedRuns },
    `kept up with ${sustained} events per second; most completed per second ${capacity}${unfinishedRuns ? `; ${unfinishedRuns} runs still unfinished when the last stage stopped waiting` : ''}`,
  )
}

const SCENARIOS: Record<string, (ctx: Context) => Promise<void>> = {
  fairness,
  newcomer,
  'ondemand-isolation': ondemandIsolation,
  'rate-limit': rateLimit,
  'schedule-race': scheduleRace,
  'duplicate-events': duplicateEvents,
  'continue-as-new': continueAsNew,
}

const OPTIONAL_SCENARIOS: Record<string, (ctx: Context) => Promise<void>> = { throughput }

async function main() {
  const wanted = (process.env.LOAD_SCENARIOS ?? 'all').split(',').map((name) => name.trim()).filter(Boolean)
  const unknown = wanted.filter((name) => name !== 'all' && !Object.hasOwn(SCENARIOS, name) && !Object.hasOwn(OPTIONAL_SCENARIOS, name))
  if (unknown.length) throw new Error(`Unknown scenarios: ${unknown.join(', ')}. Known: ${[...Object.keys(SCENARIOS), ...Object.keys(OPTIONAL_SCENARIOS)].join(', ')}`)
  const names = wanted.includes('all') ? [...Object.keys(SCENARIOS), ...wanted.filter((name) => Object.hasOwn(OPTIONAL_SCENARIOS, name))] : wanted
  await waitFor('api health', async () => ((await api('GET', '/health').catch(() => ({ status: 0 }))).status === 200 ? true : undefined))
  await waitFor('media health', async () => ((await call('GET', `${MEDIA}/health`).catch(() => ({ status: 0 }))).status === 200 ? true : undefined))
  await getCollections()
  const ctx: Context = { suffix: randomBytes(3).toString('hex'), temporal: await getTemporalClient() }
  const startedAt = new Date()
  console.log(`load harness ${ctx.suffix} against ${API}: ${names.join(', ')}`)
  console.log(`assumed engine: ${ENGINE_REPLICAS} replicas, on-demand ${ONDEMAND_ACTIVITY_SLOTS} and event ${EVENT_ACTIVITY_SLOTS} activity slots per replica, batch size ${BATCH_SIZE}`)
  const durationsMs: Record<string, number> = {}
  for (const name of names) {
    console.log(`\n=== ${name} ===`)
    const scenarioStartedAt = Date.now()
    try {
      await (SCENARIOS[name] ?? OPTIONAL_SCENARIOS[name])(ctx)
    } catch (error) {
      check(name, false, 'scenario completes without error', {}, (error as Error).message)
    }
    durationsMs[name] = Date.now() - scenarioStartedAt
    for (const verdict of verdicts) if (verdict.scenario === name && verdict.durationMs === undefined) verdict.durationMs = durationsMs[name]
  }
  const failed = verdicts.filter((verdict) => !verdict.ok)
  table(
    'summary',
    ['scenario', 'result', 'duration (ms)', 'detail'],
    verdicts.map((verdict) => [verdict.scenario, verdict.ok ? 'PASS' : 'FAIL', verdict.durationMs, verdict.detail]),
  )
  console.log(`\n${verdicts.length - failed.length}/${verdicts.length} scenarios passed`)
  if (process.env.LOAD_REPORT) {
    const report = { suffix: ctx.suffix, api: API, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), assumptions: { engineReplicas: ENGINE_REPLICAS, ondemandActivitySlots: ONDEMAND_ACTIVITY_SLOTS, eventActivitySlots: EVENT_ACTIVITY_SLOTS, batchSize: BATCH_SIZE }, passed: verdicts.length - failed.length, failed: failed.length, scenarios: verdicts }
    writeFileSync(process.env.LOAD_REPORT, JSON.stringify(report, null, 2))
    console.log(`report written to ${process.env.LOAD_REPORT}`)
  }
  process.exit(failed.length ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
