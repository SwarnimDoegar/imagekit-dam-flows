import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'
import { basename, extname } from 'node:path'
import { ApFile } from '@activepieces/pieces-framework'
import { getFile, putFile } from '../shared/aws'
import { config } from '../shared/config'
import { getRedis } from '../shared/runs'
import type { AnyProp } from './piece-registry'

const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_INLINE_OUTPUT_BYTES = 64 * 1024
const MASK = '••••'

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  const lower = address.toLowerCase()
  return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('::ffff:')
}

const MAX_HYDRATED_OUTPUT_BYTES = 10 * 1024 * 1024

export function accountFileKey(accountId: string, ref: string): string | undefined {
  const prefix = `s3://${config.filesBucket()}/`
  if (!ref.startsWith(prefix)) return undefined
  const key = ref.slice(prefix.length)
  if (!key.startsWith(`accounts/${accountId}/`) || key.includes('..')) {
    throw new Error('That file belongs to another account')
  }
  return key
}

export async function readLimited(response: { headers: { get(name: string): string | null }; body: unknown }, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > limit) throw new Error(`File is larger than ${limit} bytes`)
  if (!response.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > limit) throw new Error(`File is larger than ${limit} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export async function toApFile(value: unknown, accountId: string): Promise<ApFile> {
  if (value instanceof ApFile) {
    return value
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('File input must be an https URL, a base64 data URI or a file from an earlier step')
  }
  const storedKey = accountFileKey(accountId, value)
  if (storedKey) {
    const stored = await getFile(storedKey)
    if (stored.body.length > MAX_FILE_BYTES) throw new Error(`File is larger than ${MAX_FILE_BYTES} bytes`)
    const filename = basename(storedKey)
    return new ApFile(filename, stored.body, extname(filename).replace('.', '') || 'bin')
  }
  if (value.startsWith('data:')) {
    const [header, payload] = value.split(',', 2)
    const extension = header.match(/data:[^/]+\/([^;]+)/)?.[1] ?? 'bin'
    return new ApFile(`file.${extension}`, Buffer.from(payload, 'base64'), extension)
  }
  const url = new URL(value)
  if (url.protocol !== 'https:') {
    throw new Error(`Only https URLs are allowed for file inputs, got ${url.protocol}`)
  }
  if (!process.env.EGRESS_PROXY) {
    const addresses = await dns.lookup(url.hostname, { all: true })
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw new Error(`Blocked file URL ${url.hostname}: resolves to a private address`)
    }
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
  if (!response.ok) {
    throw new Error(`Downloading ${url.href} failed with HTTP ${response.status}`)
  }
  const data = await readLimited(response, MAX_FILE_BYTES)
  const filename = basename(url.pathname) || 'file'
  return new ApFile(filename, data, extname(filename).replace('.', '') || 'bin')
}

export async function hydrateOutputs<T extends { steps: Record<string, { output?: unknown }> }>(accountId: string, context: T): Promise<T> {
  const steps: Record<string, { output?: unknown }> = {}
  for (const [name, record] of Object.entries(context.steps)) {
    const output = record.output as { $ref?: unknown; bytes?: unknown } | undefined
    if (output && typeof output === 'object' && typeof output.$ref === 'string') {
      const key = accountFileKey(accountId, output.$ref)
      if (key && Number(output.bytes ?? 0) <= MAX_HYDRATED_OUTPUT_BYTES) {
        steps[name] = { ...record, output: JSON.parse((await getFile(key)).body.toString('utf8')) }
        continue
      }
    }
    steps[name] = record
  }
  return { ...context, steps }
}

export async function normalizeProps(props: Record<string, AnyProp>, input: Record<string, unknown>, accountId: string): Promise<Record<string, unknown>> {
  const normalized: Record<string, unknown> = { ...input }
  for (const [key, prop] of Object.entries(props)) {
    if ((normalized[key] === undefined || normalized[key] === '') && prop.required) {
      throw new Error(`Missing required input "${key}" (${prop.displayName ?? key})`)
    }
    if (prop.type === 'FILE' && normalized[key] !== undefined) {
      normalized[key] = await toApFile(normalized[key], accountId)
    }
    if (prop.type === 'NUMBER' && typeof normalized[key] === 'string' && normalized[key] !== '') {
      normalized[key] = Number(normalized[key])
    }
  }
  return normalized
}

type ContextParams = {
  accountId: string
  flowId: string
  runId: string
  stepName: string
  invocation: string
  auth?: Record<string, unknown>
  propsValue: Record<string, unknown>
}

const STORE_TTL_SECONDS = 30 * 86_400

export const storageName = (invocation: string) => invocation.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 200)

export function buildPieceContext({ accountId, flowId, runId, stepName, invocation, auth, propsValue }: ContextParams) {
  const storeKey = (key: string, scope?: string) => `damflows:store:${accountId}:${scope === 'PROJECT' ? 'project' : flowId}:${key}`
  const unsupported = (feature: string) => () => {
    throw new Error(`"${feature}" is not supported by this runner`)
  }
  return {
    executionType: 'BEGIN',
    auth,
    propsValue,
    store: {
      async get(key: string, scope?: string) {
        const raw = await getRedis().get(storeKey(key, scope))
        return raw === null ? null : JSON.parse(raw)
      },
      async put(key: string, value: unknown, scope?: string) {
        await getRedis().set(storeKey(key, scope), JSON.stringify(value ?? null), 'EX', STORE_TTL_SECONDS)
        return value
      },
      async delete(key: string, scope?: string) {
        await getRedis().del(storeKey(key, scope))
      },
    },
    files: {
      async write({ fileName, data }: { fileName: string; data: Buffer }) {
        return putFile(`accounts/${accountId}/runs/${runId}/${storageName(invocation)}-${basename(fileName)}`, data)
      },
    },
    server: { apiUrl: 'http://runner.invalid/api/', publicUrl: 'http://runner.invalid/', token: 'none' },
    project: { id: accountId, externalId: async () => accountId },
    flows: { list: async () => ({ data: [], next: null, previous: null }), current: { id: flowId, version: { id: flowId } } },
    step: { name: stepName },
    connections: { get: async () => null },
    tags: { add: async () => undefined },
    output: { update: async () => undefined },
    run: {
      id: runId,
      canPause: false,
      stop: unsupported('run.stop'),
      respond: unsupported('run.respond'),
      createWaitpoint: unsupported('run.createWaitpoint'),
      waitForWaitpoint: unsupported('run.waitForWaitpoint'),
    },
  }
}

export function secretStrings(auth: Record<string, unknown> | undefined, publicFields: string[] = []): string[] {
  if (!auth) {
    return []
  }
  if (publicFields.length && auth.props && typeof auth.props === 'object') {
    const props = auth.props as Record<string, unknown>
    auth = { ...auth, props: Object.fromEntries(Object.entries(props).filter(([key]) => !publicFields.includes(key))) }
  }
  const found: string[] = []
  const visit = (value: unknown) => {
    if (typeof value === 'string' && value.length >= 4 && value !== auth.type) {
      found.push(value)
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(visit)
    }
  }
  visit(auth)
  return Array.from(new Set(found)).sort((left, right) => right.length - left.length)
}

export function maskText(text: string, secrets: string[]): string {
  return secrets.reduce((masked, secret) => masked.split(secret).join(MASK), text)
}

export function redact<T>(value: T, secrets: string[]): T {
  if (secrets.length === 0) return value
  if (typeof value === 'string') return maskText(value, secrets) as T
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets)) as T
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [maskText(key, secrets), redact(item, secrets)])) as T
  }
  return value
}

export async function finalizeOutput(accountId: string, runId: string, invocation: string, output: unknown, secrets: string[]): Promise<unknown> {
  const plain = JSON.parse(
    JSON.stringify(output, (_key, item) => {
      if (item && typeof item === 'object' && item.type === 'Buffer' && Array.isArray(item.data)) {
        return { type: 'Buffer', bytes: item.data.length }
      }
      return typeof item === 'bigint' ? item.toString() : item
    }) ?? 'null',
  )
  const serialized = JSON.stringify(redact(plain, secrets))
  if (serialized.length <= MAX_INLINE_OUTPUT_BYTES) {
    return JSON.parse(serialized)
  }
  const ref = await putFile(`accounts/${accountId}/runs/${runId}/${storageName(invocation)}.output.json`, serialized, 'application/json')
  return { $ref: ref, bytes: serialized.length }
}
