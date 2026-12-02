import { writeFileSync } from 'node:fs'
import { bundleWorkflowCode } from '@temporalio/worker'
import { BENCH_WORKFLOWS } from '../e2e/bench/bundle'
import { ENGINE_WORKFLOWS } from '../engine/workflow-bundle'

async function main() {
  for (const { workflowsPath, codePath } of [ENGINE_WORKFLOWS, BENCH_WORKFLOWS]) {
    const { code } = await bundleWorkflowCode({ workflowsPath })
    writeFileSync(codePath, code)
    console.log(`workflow bundle written to ${codePath} (${Math.round(code.length / 1024)} KB)`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
