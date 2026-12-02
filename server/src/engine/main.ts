import { enforceTlsVerification, routeEgressThroughProxy } from '../runner/hardening'

enforceTlsVerification()
routeEgressThroughProxy(process.env.EGRESS_PROXY)

import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client'
import { readCatalog } from '../shared/catalog'
import { config } from '../shared/config'
import { getCollections } from '../shared/mongo'
import { PRIORITY_ENGINE } from '../shared/run-types'
import { getTemporalClient } from '../shared/runs'
import { getPiece } from '../runner/piece-registry'
import { buildApi } from './api'
import { startConsumer } from './consumer'
import { queueName } from './queues'
import { startSchedulePoller } from './scheduler'
import { startWorkers } from './workers'

const log = (message: string) => console.log(`[engine] ${message}`)

async function startEngineWorkflows(): Promise<void> {
  const client = await getTemporalClient()
  const start = async (workflowType: string, workflowId: string, args: unknown[]) => {
    try {
      await client.workflow.start(workflowType, { taskQueue: queueName('event', 0), workflowId, args, workflowIdConflictPolicy: 'USE_EXISTING', priority: { priorityKey: PRIORITY_ENGINE } })
      log(`started ${workflowType} as ${workflowId}`)
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error
    }
  }
  await start('credentialRefresh', 'credential-refresh', [0])
  await start('archivalSweep', 'archival-sweep', [config.sweepIntervalMs(), 0])
}

async function startFront(): Promise<{ stop: () => Promise<void> }> {
  await startEngineWorkflows()
  const poller = startSchedulePoller()
  const consumer = await startConsumer()
  const api = buildApi()
  await api.listen({ host: '0.0.0.0', port: config.port('3000') })
  log(`internal API on ${config.port('3000')}; shards ${JSON.stringify(config.shards())}`)
  return {
    stop: async () => {
      await Promise.allSettled([api.close(), poller.stop(), consumer.stop()])
    },
  }
}

async function main() {
  const role = config.engineRole()
  await getCollections()
  if (role !== 'workflows') {
    for (const connector of readCatalog()) getPiece(connector.name)
    log(`${readCatalog().length} connectors loaded, egress via ${process.env.EGRESS_PROXY ?? 'direct'}`)
  }
  const workers = role === 'api' ? undefined : await startWorkers(role)
  const front = role === 'all' || role === 'api' ? await startFront() : undefined
  log(`running as ${role}`)
  let stopping = false
  const stop = async (signal: string) => {
    if (stopping) return
    stopping = true
    log(`${signal}: shutting down`)
    await front?.stop()
    workers?.shutdown()
    await workers?.done.catch(() => undefined)
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void stop(signal))
  await workers?.done
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
