import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { Client, Connection } from '@temporalio/client'
import { config } from '../../shared/config'
import { retry } from '../../shared/retry'
import { inChunks, maxOf, mean, percentile, perSecond, range, round, sleep, table } from '../helpers'
import type { BenchBurstInput, BenchBurstResult, BenchLoopInput, BenchLoopResult } from './workflows'

const number = (name: string, fallback: number) => Number(process.env[name] || fallback)
const numbers = (name: string, fallback: string) =>
  (process.env[name] || fallback)
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0)

const WORKER = process.env.BENCH_WORKER_URL || 'http://bench-worker'
const METRICS_URL = `${WORKER}:${number('BENCH_METRICS_PORT', 9464)}/metrics`
const STATS_URL = `${WORKER}:${number('BENCH_STATS_PORT', 9465)}/stats`
const QUEUE = process.env.BENCH_QUEUE || 'bench'
const MODE = process.env.BENCH_MODE || 'all'
const LOOP_STAGES = numbers('BENCH_LOOP_STAGES', '50,100,200,400,800')
const STAGE_SECONDS = number('BENCH_STAGE_SECONDS', 60)
const INTERVAL_MS = number('BENCH_INTERVAL_MS', 1000)
const BURSTS = numbers('BENCH_BURSTS', '1000,5000')
const BURST_STEPS = number('BENCH_BURST_STEPS', 3)
const ACTIVITY_MS = number('BENCH_ACTIVITY_MS', 0)
const START_CONCURRENCY = number('BENCH_START_CONCURRENCY', 50)
const COOLDOWN_MS = 5000
const POLL_MS = 250
const MAX_LOOP_ITERATIONS = 2000
const RESULT_SAMPLE = 500
const METRIC_PREFIX = 'temporal_'

type Scrape = Map<string, number>
type WorkerStats = { at: number; cpuMicros: number; rssBytes: number; cachedWorkflows: number; periods?: number; throttledPeriods?: number }
type Outcome = 'done' | 'failed' | 'timeout' | 'worker-down'
type Spread = { mean?: number; p50?: number; p95?: number; p99?: number; max?: number }
type Latency = { count: number; p50?: string; p95?: string; p99?: string }
type Resources = ReturnType<typeof summarize>
type StageReport = {
  mode: 'loop' | 'burst'
  workflows: number
  outcome: Outcome
  failed: number
  startedAt: string
  startMs: number
  wallMs: number
  workflowTasksPerSecond: number
  workflowTaskWait: Latency
  workflowTaskExecution: Latency
  activityWait: Latency
  cacheHitPercent?: number
  resources: Resources
  loop?: { iterations: number; targetPerSecond: number; latenessMs: Spread; slowdown?: number }
  burst?: { steps: number; startRatePerSecond: number; completedPerSecond?: number; endToEndMs: Spread }
}

async function scrape(): Promise<Scrape> {
  const text = await (await fetch(METRICS_URL)).text()
  const values: Scrape = new Map()
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z_:][\w:]*)(?:\{([^}]*)\})?\s+(\S+)/.exec(line)
    if (!match) continue
    const le = match[2] ? /(?:^|,)le="([^"]+)"/.exec(match[2])?.[1] : undefined
    const key = le === undefined ? match[1] : `${match[1]}|${le}`
    const value = Number(match[3])
    if (Number.isFinite(value)) values.set(key, (values.get(key) ?? 0) + value)
  }
  return values
}

const delta = (before: Scrape, after: Scrape, key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0)
const counter = (before: Scrape, after: Scrape, name: string) => delta(before, after, `${METRIC_PREFIX}${name}`)

function latency(before: Scrape, after: Scrape, name: string): Latency {
  const prefix = `${METRIC_PREFIX}${name}_bucket|`
  const buckets = [...after.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => ({ le: key.slice(prefix.length) === '+Inf' ? Infinity : Number(key.slice(prefix.length)), cumulative: delta(before, after, key) }))
    .sort((left, right) => left.le - right.le)
  const count = buckets.length ? buckets[buckets.length - 1].cumulative : 0
  const at = (fraction: number) => {
    const hit = count ? buckets.find((bucket) => bucket.cumulative >= fraction * count) : undefined
    if (!hit) return undefined
    return hit.le === Infinity ? `>${buckets[buckets.length - 2]?.le}` : `<=${hit.le}`
  }
  return { count, p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

async function workerStats(): Promise<WorkerStats> {
  return (await fetch(STATS_URL)).json() as Promise<WorkerStats>
}

function summarize(samples: WorkerStats[]) {
  const cpu: number[] = []
  for (let index = 1; index < samples.length; index++) {
    const wallMicros = (samples[index].at - samples[index - 1].at) * 1000
    if (wallMicros > 0) cpu.push(((samples[index].cpuMicros - samples[index - 1].cpuMicros) / wallMicros) * 100)
  }
  const first = samples[0]
  const last = samples[samples.length - 1]
  const periods = (last?.periods ?? 0) - (first?.periods ?? 0)
  const throttled = (last?.throttledPeriods ?? 0) - (first?.throttledPeriods ?? 0)
  return {
    cpuMeanPercent: round(mean(cpu), 1),
    cpuPeakPercent: round(maxOf(cpu), 1),
    throttledPeriodsPercent: periods > 0 ? round((throttled / periods) * 100, 1) : undefined,
    rssPeakMb: Math.round(maxOf(samples.map((sample) => sample.rssBytes)) / 1048576),
    cachedWorkflowsPeak: maxOf(samples.map((sample) => sample.cachedWorkflows)),
  }
}

function sampler() {
  const samples: WorkerStats[] = []
  let failures = 0
  let running = true
  const loop = (async () => {
    while (running) {
      try {
        samples.push(await workerStats())
        failures = 0
      } catch {
        failures += 1
      }
      await sleep(1000)
    }
  })()
  return {
    healthy: () => failures < 5,
    stop: async () => {
      running = false
      await loop
      return summarize(samples)
    },
  }
}

async function waitForClosed(before: Scrape, count: number, timeoutMs: number, healthy: () => boolean): Promise<Outcome> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!healthy()) return 'worker-down'
    const now = await scrape().catch(() => undefined)
    if (now && counter(before, now, 'workflow_completed') + counter(before, now, 'workflow_failed') >= count) return counter(before, now, 'workflow_failed') > 0 ? 'failed' : 'done'
    await sleep(POLL_MS)
  }
  return 'timeout'
}

async function terminate(client: Client, ids: string[]): Promise<void> {
  await inChunks(ids, START_CONCURRENCY, (id) => client.workflow.getHandle(id).terminate('bench stage ended early').catch(() => undefined))
}

const spread = (values: number[]): Spread => (values.length ? { mean: round(mean(values), 1), p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99), max: maxOf(values) } : {})

const sampleIds = (ids: string[]) => {
  const step = Math.max(1, Math.floor(ids.length / RESULT_SAMPLE))
  return ids.filter((_, index) => index % step === 0)
}

async function runStage(client: Client, mode: 'loop' | 'burst', ids: string[], start: (id: string) => Promise<unknown>, timeoutMs: number) {
  const before = await scrape()
  const usage = sampler()
  const startedAt = Date.now()
  await inChunks(ids, START_CONCURRENCY, start)
  const startMs = Date.now() - startedAt
  const outcome = await waitForClosed(before, ids.length, timeoutMs, usage.healthy)
  const wallMs = Date.now() - startedAt
  const after = await scrape().catch(() => before)
  const resources = await usage.stop()
  if (outcome === 'timeout' || outcome === 'worker-down') await terminate(client, ids)
  const hits = counter(before, after, 'sticky_cache_hit')
  const misses = counter(before, after, 'sticky_cache_miss')
  const execution = latency(before, after, 'workflow_task_execution_latency')
  const report: StageReport = {
    mode,
    workflows: ids.length,
    outcome,
    failed: counter(before, after, 'workflow_failed'),
    startedAt: new Date(startedAt).toISOString(),
    startMs,
    wallMs,
    workflowTasksPerSecond: perSecond(execution.count, wallMs),
    workflowTaskWait: latency(before, after, 'workflow_task_schedule_to_start_latency'),
    workflowTaskExecution: execution,
    activityWait: latency(before, after, 'activity_schedule_to_start_latency'),
    cacheHitPercent: hits + misses ? round((hits / (hits + misses)) * 100, 1) : undefined,
    resources,
  }
  return report
}

async function closedResults<T>(client: Client, report: StageReport, ids: string[]): Promise<T[]> {
  if (report.outcome !== 'done' && report.outcome !== 'failed') return []
  const results = await inChunks(ids, START_CONCURRENCY, (id) => (client.workflow.getHandle(id).result() as Promise<T>).catch(() => undefined))
  return results.filter((result): result is T => result !== undefined)
}

async function loopStage(client: Client, tag: string, workflows: number): Promise<StageReport> {
  const iterations = Math.max(1, Math.round((STAGE_SECONDS * 1000) / INTERVAL_MS))
  if (iterations > MAX_LOOP_ITERATIONS) throw new Error(`BENCH_STAGE_SECONDS / BENCH_INTERVAL_MS gives ${iterations} iterations; the limit is ${MAX_LOOP_ITERATIONS} to keep each workflow history well under Temporal's event limit`)
  const input: BenchLoopInput = { intervalMs: INTERVAL_MS, iterations, activityMs: ACTIVITY_MS }
  const ids = range(workflows).map((index) => `bench-${tag}-loop${workflows}-${index}`)
  const report = await runStage(client, 'loop', ids, (workflowId) => client.workflow.start('benchLoop', { taskQueue: QUEUE, workflowId, args: [input] }), STAGE_SECONDS * 3000 + 120_000)
  const results = await closedResults<BenchLoopResult>(client, report, ids)
  const slowdown = results.map((result) => (result.finishedAt - result.startedAt) / (iterations * INTERVAL_MS))
  report.loop = { iterations, targetPerSecond: round((workflows * 1000) / INTERVAL_MS, 1), latenessMs: spread(results.flatMap((result) => result.latenessMs)), slowdown: slowdown.length ? round(mean(slowdown), 3) : undefined }
  return report
}

async function burstStage(client: Client, tag: string, workflows: number): Promise<StageReport> {
  const input: BenchBurstInput = { steps: BURST_STEPS, activityMs: ACTIVITY_MS }
  const ids = range(workflows).map((index) => `bench-${tag}-burst${workflows}-${index}`)
  const report = await runStage(client, 'burst', ids, (workflowId) => client.workflow.start('benchBurst', { taskQueue: QUEUE, workflowId, args: [input] }), 600_000)
  const results = await closedResults<BenchBurstResult>(client, report, sampleIds(ids))
  report.burst = {
    steps: BURST_STEPS,
    startRatePerSecond: perSecond(workflows, report.startMs),
    completedPerSecond: report.outcome === 'done' ? perSecond(workflows, report.wallMs) : undefined,
    endToEndMs: spread(results.map((result) => result.finishedAt - result.startedAt)),
  }
  return report
}

const shared = (report: StageReport) => [
  report.outcome,
  report.failed,
  report.workflowTasksPerSecond,
  report.workflowTaskWait.p95,
  report.workflowTaskExecution.p95,
  report.activityWait.p95,
  report.cacheHitPercent,
  report.resources.cpuMeanPercent,
  report.resources.cpuPeakPercent,
  report.resources.throttledPeriodsPercent,
  report.resources.rssPeakMb,
  report.resources.cachedWorkflowsPeak,
]
const SHARED_HEADERS = ['outcome', 'failed', 'WFT/s', 'WFT wait p95 ms', 'WFT exec p95 ms', 'activity wait p95 ms', 'cache hit %', 'CPU mean %', 'CPU peak %', 'throttled periods %', 'RSS peak MB', 'cached peak']

async function main() {
  const connection = await retry('temporal', () => Connection.connect({ address: config.temporalAddress() }))
  const client = new Client({ connection, namespace: config.temporalNamespace() })
  await retry('bench-worker', workerStats)
  const tag = randomBytes(3).toString('hex')
  console.log(`bench ${tag}: mode ${MODE}, queue ${QUEUE}, interval ${INTERVAL_MS} ms, ${STAGE_SECONDS} s per loop stage, loop stages ${LOOP_STAGES.join(', ')}, bursts ${BURSTS.join(', ')} x ${BURST_STEPS} steps, activity ${ACTIVITY_MS} ms`)
  const reports: StageReport[] = []
  const stages = [
    ...(MODE === 'burst' ? [] : LOOP_STAGES.map((workflows) => () => loopStage(client, tag, workflows))),
    ...(MODE === 'loop' ? [] : BURSTS.map((workflows) => () => burstStage(client, tag, workflows))),
  ]
  let stopped: string | undefined
  for (const stage of stages) {
    try {
      const report = await stage()
      reports.push(report)
      console.log(`${report.mode} ${report.workflows}: ${report.outcome} in ${round(report.wallMs / 1000, 1)} s, CPU mean ${report.resources.cpuMeanPercent}%, RSS peak ${report.resources.rssPeakMb} MB`)
      if (report.outcome === 'worker-down') break
    } catch (error) {
      stopped = error instanceof Error ? error.message : String(error)
      console.error(`bench stopped: ${stopped}`)
      break
    }
    await sleep(COOLDOWN_MS)
  }
  const loops = reports.filter((report) => report.loop)
  if (loops.length) {
    table(
      `loop: each workflow sleeps ${INTERVAL_MS} ms then runs one activity, ${loops[0].loop!.iterations} times`,
      ['workflows', 'target loops/s', 'lateness p50 ms', 'p95 ms', 'p99 ms', 'max ms', 'slowdown', ...SHARED_HEADERS],
      loops.map((report) => [report.workflows, report.loop!.targetPerSecond, report.loop!.latenessMs.p50, report.loop!.latenessMs.p95, report.loop!.latenessMs.p99, report.loop!.latenessMs.max, report.loop!.slowdown, ...shared(report)]),
    )
  }
  const bursts = reports.filter((report) => report.burst)
  if (bursts.length) {
    table(
      `burst: start N workflows, ${START_CONCURRENCY} start calls at a time; each runs ${BURST_STEPS} activities in sequence`,
      ['workflows', 'start rate/s', 'drain s', 'done/s', 'e2e p50 ms', 'p95 ms', 'max ms', ...SHARED_HEADERS],
      bursts.map((report) => [report.workflows, report.burst!.startRatePerSecond, round(report.wallMs / 1000, 1), report.burst!.completedPerSecond, report.burst!.endToEndMs.p50, report.burst!.endToEndMs.p95, report.burst!.endToEndMs.max, ...shared(report)]),
    )
  }
  if (process.env.BENCH_REPORT) {
    writeFileSync(process.env.BENCH_REPORT, JSON.stringify({ tag, settings: { MODE, QUEUE, INTERVAL_MS, STAGE_SECONDS, LOOP_STAGES, BURSTS, BURST_STEPS, ACTIVITY_MS, START_CONCURRENCY }, stopped, stages: reports }, null, 2))
    console.log(`report written to ${process.env.BENCH_REPORT}`)
  }
  process.exit(stopped || reports.some((report) => report.outcome !== 'done') ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
