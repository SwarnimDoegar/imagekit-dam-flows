import { hostname } from 'node:os'
import { NativeConnection, Worker } from '@temporalio/worker'
import { config, type EngineRole } from '../shared/config'
import { retry } from '../shared/retry'
import { shareWorkerConnection } from '../shared/runs'
import * as orchestratorActivities from '../orchestrator/activities'
import * as runnerActivities from '../runner/activities'
import { polledQueues, type QueueSpec } from './queues'
import { ENGINE_WORKFLOWS } from './workflow-bundle'

const log = (message: string) => console.log(`[workers] ${message}`)

export type WorkerSet = { queues: QueueSpec[]; done: Promise<void>; shutdown: () => void }

export async function startWorkers(role: Exclude<EngineRole, 'api'>): Promise<WorkerSet> {
  const queues = polledQueues()
  const connection = await retry('temporal', () => NativeConnection.connect({ address: config.temporalAddress() }))
  const runsWorkflows = role !== 'activities'
  const runsActivities = role !== 'workflows'
  if (runsWorkflows) shareWorkerConnection(connection)
  const activities = runsActivities ? { ...orchestratorActivities, ...runnerActivities } : orchestratorActivities
  const pollers = { type: 'autoscaling' as const, ...config.pollers() }
  const eagerActivityReservations = config.eagerActivityReservations()
  const workers: Worker[] = []
  for (const queue of queues) {
    const worker = await retry(`temporal-worker-${queue.name}`, () =>
      Worker.create({
        connection,
        namespace: config.temporalNamespace(),
        taskQueue: queue.name,
        ...(runsWorkflows ? { workflowBundle: { codePath: ENGINE_WORKFLOWS.codePath }, reuseV8Context: true, maxConcurrentWorkflowTaskExecutions: queue.workflows, workflowTaskPollerBehavior: pollers } : {}),
        ...(runsActivities ? { maxConcurrentActivityTaskExecutions: queue.activities, activityTaskPollerBehavior: pollers } : {}),
        ...(runsWorkflows ? { maxEagerActivityReservationsPerWorkflowTask: runsActivities ? eagerActivityReservations : 0 } : {}),
        enableNonLocalActivities: runsActivities,
        activities,
        identity: `${hostname()}:${queue.name}`,
      }),
    )
    workers.push(worker)
    const slots = [runsActivities ? `${queue.activities} activity` : '', runsWorkflows ? `${queue.workflows} workflow` : ''].filter(Boolean).join(' and ')
    log(`polling "${queue.name}" (${queue.family} shard ${queue.shard}) for ${role === 'all' ? 'workflows and activities' : role} with ${slots} slots, ${pollers.minimum} to ${pollers.maximum} autoscaled pollers each`)
  }
  const done = Promise.all(workers.map((worker) => worker.run())).then(() => undefined)
  return {
    queues,
    done,
    shutdown: () => {
      for (const worker of workers) worker.shutdown()
    },
  }
}
