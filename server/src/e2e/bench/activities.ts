import { setTimeout as delay } from 'node:timers/promises'

export async function benchTick(activityMs: number): Promise<void> {
  if (activityMs > 0) await delay(activityMs)
}
