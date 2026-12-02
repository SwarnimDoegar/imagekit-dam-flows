import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage } from 'node:http'

export type HttpObservation = { status?: number; headers?: Record<string, string> }

const HIDDEN_HEADERS = new Set(['set-cookie', 'set-cookie2'])
const HEADER_NAME = /^[a-z0-9_-]+$/
const MAX_HEADERS = 64
const MAX_HEADER_LENGTH = 1024

const current = new AsyncLocalStorage<HttpObservation>()
const owners = new WeakMap<object, HttpObservation>()

function claim(request: object): void {
  const observation = current.getStore()
  if (observation && !owners.has(request)) owners.set(request, observation)
}

export function headerRecord(pairs: Iterable<[string, string]>): Record<string, string> {
  const headers = new Map<string, string>()
  for (const [rawName, value] of pairs) {
    const name = rawName.toLowerCase()
    if (HIDDEN_HEADERS.has(name) || !HEADER_NAME.test(name)) continue
    const previous = headers.get(name)
    if (previous === undefined && headers.size >= MAX_HEADERS) break
    headers.set(name, (previous === undefined ? value : `${previous}, ${value}`).slice(0, MAX_HEADER_LENGTH))
  }
  return Object.fromEntries(headers)
}

export function* objectPairs(headers: unknown): Generator<[string, string]> {
  if (headers === null || typeof headers !== 'object') return
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) yield [name, value.join(', ')]
    else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') yield [name, String(value)]
  }
}

function* rawPairs(headers: unknown): Generator<[string, string]> {
  if (!Array.isArray(headers)) return
  for (let index = 0; index + 1 < headers.length; index += 2) yield [String(headers[index]), String(headers[index + 1])]
}

function settle(request: object, status: number, pairs: Iterable<[string, string]>): void {
  const observation = owners.get(request)
  if (!observation) return
  observation.status = status
  observation.headers = headerRecord(pairs)
}

subscribe('http.client.request.created', (message) => claim((message as { request: ClientRequest }).request))
subscribe('http.client.request.start', (message) => claim((message as { request: ClientRequest }).request))
subscribe('http.client.response.finish', (message) => {
  const { request, response } = message as { request: ClientRequest; response: IncomingMessage }
  settle(request, response.statusCode ?? 0, objectPairs(response.headers))
})
subscribe('undici:request:create', (message) => claim((message as { request: object }).request))
subscribe('undici:request:headers', (message) => {
  const { request, response } = message as { request: object; response: { statusCode: number; headers: unknown } }
  settle(request, response.statusCode, rawPairs(response.headers))
})

export function observeHttp<T>(observation: HttpObservation, run: () => Promise<T>): Promise<T> {
  return current.run(observation, run)
}

export function failedResponse(observation: HttpObservation | undefined): HttpObservation | undefined {
  return observation?.status !== undefined && observation.status >= 400 ? observation : undefined
}
