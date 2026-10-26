import { NativeConnection, Worker } from '@temporalio/worker'
import { config } from '../shared/config'
import { getCollections } from '../shared/mongo'
import { retry } from '../shared/retry'
import * as activities from './activities'

async function main() {
  await getCollections()
  const connection = await retry('temporal', () => NativeConnection.connect({ address: config.temporalAddress() }))
  const worker = await retry('temporal-worker', () => Worker.create({
    connection,
    namespace: config.temporalNamespace(),
    taskQueue: config.flowsTaskQueue(),
    workflowsPath: require.resolve('./workflows'),
    activities,
  }))
  console.log(`[orchestrator] polling "${config.flowsTaskQueue()}"`)
  await worker.run()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
