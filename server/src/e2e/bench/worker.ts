import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { getHeapStatistics } from 'node:v8'
import { NativeConnection, Runtime, Worker } from '@temporalio/worker'
import { config } from '../../shared/config'
import { retry } from '../../shared/retry'
import * as activities from './activities'
import { BENCH_WORKFLOWS } from './bundle'

const QUEUE = process.env.BENCH_QUEUE || 'bench'
const METRICS_PORT = Number(process.env.BENCH_METRICS_PORT || 9464)
const STATS_PORT = Number(process.env.BENCH_STATS_PORT || 9465)
const LATENCY_BUCKETS_MS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000]
const LATENCY_METRICS = ['workflow_task_schedule_to_start_latency', 'workflow_task_execution_latency', 'activity_schedule_to_start_latency']

function cpuPeriods(): { periods?: number; throttledPeriods?: number } {
  let text: string
  try {
    text = readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8')
  } catch {
    return {}
  }
  const field = (name: string) => {
    const match = new RegExp(`^${name} (\\d+)$`, 'm').exec(text)
    return match ? Number(match[1]) : undefined
  }
  return { periods: field('nr_periods'), throttledPeriods: field('nr_throttled') }
}

async function main() {
  Runtime.install({
    telemetryOptions: {
      metrics: {
        prometheus: {
          bindAddress: `0.0.0.0:${METRICS_PORT}`,
          histogramBucketOverrides: Object.fromEntries(LATENCY_METRICS.map((name) => [name, LATENCY_BUCKETS_MS])),
        },
      },
    },
  })
  const connection = await retry('temporal', () => NativeConnection.connect({ address: config.temporalAddress() }))
  const pollers = { type: 'autoscaling' as const, ...config.pollers() }
  const maxCachedWorkflows = process.env.BENCH_MAX_CACHED_WORKFLOWS ? Number(process.env.BENCH_MAX_CACHED_WORKFLOWS) : undefined
  const worker = await Worker.create({
    connection,
    namespace: config.temporalNamespace(),
    taskQueue: QUEUE,
    workflowBundle: { codePath: BENCH_WORKFLOWS.codePath },
    reuseV8Context: true,
    activities,
    identity: `${hostname()}:${QUEUE}`,
    maxConcurrentWorkflowTaskExecutions: Number(process.env.BENCH_WORKFLOW_SLOTS || 40),
    maxConcurrentActivityTaskExecutions: Number(process.env.BENCH_ACTIVITY_SLOTS || 100),
    workflowTaskPollerBehavior: pollers,
    activityTaskPollerBehavior: pollers,
    maxEagerActivityReservationsPerWorkflowTask: config.eagerActivityReservations(),
    ...(maxCachedWorkflows === undefined ? {} : { maxCachedWorkflows }),
  })
  const stats = createServer((request, response) => {
    if (request.url !== '/stats') {
      response.writeHead(404).end()
      return
    }
    const cpu = process.cpuUsage()
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ at: Date.now(), cpuMicros: cpu.user + cpu.system, rssBytes: process.memoryUsage().rss, cachedWorkflows: worker.getStatus().numCachedWorkflows, ...cpuPeriods() }),
    )
  })
  stats.listen(STATS_PORT)
  console.log(`[bench-worker] polling "${QUEUE}", metrics on ${METRICS_PORT}, stats on ${STATS_PORT}, heap limit ${Math.round(getHeapStatistics().heap_size_limit / 1048576)} MB`)
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => worker.shutdown())
  await worker.run()
  stats.close()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
