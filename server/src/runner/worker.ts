import { enforceTlsVerification, routeEgressThroughProxy } from './hardening'

enforceTlsVerification()
routeEgressThroughProxy(process.env.EGRESS_PROXY)

import { NativeConnection, Worker } from '@temporalio/worker'
import { config } from '../shared/config'
import { PIECES_TASK_QUEUE } from '../shared/run-types'
import { retry } from '../shared/retry'
import * as activities from './activities'
import { readCatalog } from '../shared/catalog'
import { getPiece } from './piece-registry'

async function main() {
  for (const connector of readCatalog()) {
    getPiece(connector.name)
  }
  const connection = await retry('temporal', () => NativeConnection.connect({ address: config.temporalAddress() }))
  const worker = await retry('temporal-worker', () => Worker.create({
    connection,
    namespace: config.temporalNamespace(),
    taskQueue: PIECES_TASK_QUEUE,
    activities,
    maxConcurrentActivityTaskExecutions: 20,
  }))
  console.log(`[runner] polling "${PIECES_TASK_QUEUE}" with ${readCatalog().length} connectors, egress via ${process.env.EGRESS_PROXY ?? 'direct'}`)
  await worker.run()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
