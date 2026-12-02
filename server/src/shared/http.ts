import { Agent } from 'undici'

const direct = new Agent({ connect: { timeout: 10_000 } })

type DirectInit = RequestInit & { dispatcher?: unknown }

export function directFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const withDispatcher: DirectInit = { ...init, dispatcher: direct }
  return fetch(url, withDispatcher as RequestInit)
}
