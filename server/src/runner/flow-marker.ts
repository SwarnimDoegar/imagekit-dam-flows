import { AsyncLocalStorage } from 'node:async_hooks'

export type FlowMarkerContext = { flowId: string; runId: string; depth: number; actor?: string; onPoll?: (polling: boolean) => Promise<void> }

export const flowMarker = new AsyncLocalStorage<FlowMarkerContext>()

export function flowMarkerHeaders(): Record<string, string> {
  const marker = flowMarker.getStore()
  if (!marker) return {}
  return { 'x-ik-flow-id': marker.flowId, 'x-ik-flow-run-id': marker.runId, 'x-ik-flow-depth': String(marker.depth) }
}
