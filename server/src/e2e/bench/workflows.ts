import { proxyActivities, sleep, workflowInfo } from '@temporalio/workflow'
import type * as activities from './activities'

const { benchTick } = proxyActivities<typeof activities>({ startToCloseTimeout: '1 minute', retry: { maximumAttempts: 3 } })

export type BenchLoopInput = { intervalMs: number; iterations: number; activityMs: number }
export type BenchLoopResult = { latenessMs: number[]; startedAt: number; finishedAt: number }
export type BenchBurstInput = { steps: number; activityMs: number }
export type BenchBurstResult = { startedAt: number; finishedAt: number }

export async function benchLoop(input: BenchLoopInput): Promise<BenchLoopResult> {
  const latenessMs: number[] = []
  for (let iteration = 0; iteration < input.iterations; iteration++) {
    const sleptAt = Date.now()
    await sleep(input.intervalMs)
    latenessMs.push(Date.now() - sleptAt - input.intervalMs)
    await benchTick(input.activityMs)
  }
  return { latenessMs, startedAt: workflowInfo().startTime.getTime(), finishedAt: Date.now() }
}

export async function benchBurst(input: BenchBurstInput): Promise<BenchBurstResult> {
  for (let step = 0; step < input.steps; step++) await benchTick(input.activityMs)
  return { startedAt: workflowInfo().startTime.getTime(), finishedAt: Date.now() }
}
