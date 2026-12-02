import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { HttpError } from '@activepieces/pieces-common'
import { createAction, createPiece, PieceAuth, Property } from '@activepieces/pieces-framework'
import { Agent, fetch } from 'undici'
import { config } from '../../shared/config'
import { getRedis } from '../../shared/runs'
import { generateImages } from './open-router'

const echoAuth = PieceAuth.SecretText({
  displayName: 'API token',
  description: 'Any token. It is sent as a Bearer token to a public echo service, so the run shows it arrived (masked).',
  required: true,
})

const whoAmI = createAction({
  auth: echoAuth,
  name: 'who_am_i',
  displayName: 'Echo my credentials',
  description: 'Calls postman-echo.com with the stored token as a Bearer header and returns what the server received.',
  props: {
    note: Property.ShortText({ displayName: 'Note', description: 'Sent as a query parameter', required: false }),
  },
  async run({ auth, propsValue }) {
    const url = new URL('https://postman-echo.com/get')
    if (propsValue.note) {
      url.searchParams.set('note', propsValue.note)
    }
    const response = await fetch(url, { headers: { Authorization: `Bearer ${auth.secret_text}` } })
    const body = (await response.json()) as { headers?: Record<string, string>; args?: Record<string, string> }
    return { status: response.status, receivedAuthorization: body.headers?.authorization, receivedArgs: body.args }
  },
})

const delay = createAction({
  auth: echoAuth,
  name: 'delay',
  displayName: 'Delay (test)',
  description: 'Waits the given number of milliseconds inside the worker, then returns its input. Used to simulate slow calls.',
  props: {
    ms: Property.Number({ displayName: 'Milliseconds', required: true }),
    label: Property.ShortText({ displayName: 'Label', required: false }),
  },
  async run({ propsValue }) {
    const ms = Math.min(Math.max(Number(propsValue.ms) || 0, 0), 300_000)
    const startedAt = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, ms))
    return { label: propsValue.label ?? '', ms, startedAt, finishedAt: new Date().toISOString() }
  },
})

async function bump(key: string): Promise<number> {
  const redisKey = `damflows:test-counter:${key}`
  const seen = await getRedis().incr(redisKey)
  if (seen === 1) await getRedis().expire(redisKey, 3600)
  return seen
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: number | undefined,
    message: string,
  ) {
    super(message)
  }
}

const rateLimited = createAction({
  auth: echoAuth,
  name: 'rate_limited',
  displayName: 'Rate limited (test)',
  description: 'Fails with HTTP 429 the first N times a key is used in this worker process, then succeeds.',
  props: {
    key: Property.ShortText({ displayName: 'Counter key', required: true }),
    failures: Property.Number({ displayName: 'Failures before success', required: true }),
    retryAfterSeconds: Property.Number({ displayName: 'Retry-After seconds', required: false }),
  },
  async run({ propsValue }) {
    const seen = await bump(`429:${propsValue.key}`)
    if (seen <= Number(propsValue.failures)) {
      throw new HttpStatusError(429, propsValue.retryAfterSeconds === undefined ? undefined : Number(propsValue.retryAfterSeconds), `Request failed with status code 429 (attempt ${seen})`)
    }
    return { key: propsValue.key, attempts: seen }
  },
})

const flakyAction = (name: string, displayName: string) =>
  createAction({
    auth: echoAuth,
    name,
    displayName,
    description: 'Fails with HTTP 503 the first N times a key is used in this worker process, then succeeds.',
    props: {
      key: Property.ShortText({ displayName: 'Counter key', required: true }),
      failures: Property.Number({ displayName: 'Failures before success', required: true }),
    },
    async run({ propsValue }) {
      const seen = await bump(`503:${propsValue.key}`)
      if (seen <= Number(propsValue.failures)) {
        throw new HttpStatusError(503, undefined, `Request failed with status code 503 (attempt ${seen})`)
      }
      return { key: propsValue.key, attempts: seen }
    },
  })

const flaky = flakyAction('flaky', 'Flaky (test, not idempotent)')
const flakySafe = flakyAction('flaky_safe', 'Flaky (test, idempotent)')

const generate = createAction({
  auth: echoAuth,
  name: 'generate',
  displayName: 'Generate data (test)',
  description: 'Returns an object holding a string of the requested size in kilobytes, to test large outputs.',
  props: {
    kilobytes: Property.Number({ displayName: 'Kilobytes', required: true }),
    seed: Property.ShortText({ displayName: 'Seed', required: false }),
  },
  async run({ propsValue }) {
    const size = Math.min(Math.max(Number(propsValue.kilobytes) || 0, 0), 64 * 1024) * 1024
    const seed = propsValue.seed ?? 'x'
    return { seed, bytes: size, payload: seed.repeat(Math.ceil(size / Math.max(seed.length, 1))).slice(0, size) }
  },
})

const measure = createAction({
  auth: echoAuth,
  name: 'measure',
  displayName: 'Measure input (test)',
  description: 'Returns the length and type of the value it receives, to test that large outputs reach later steps.',
  props: {
    value: Property.LongText({ displayName: 'Value', required: false }),
  },
  async run({ propsValue }) {
    const value = propsValue.value as unknown
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
    return { type: typeof value, length: text.length, head: text.slice(0, 40) }
  },
})

const directAgent = new HttpAgent()
const directDispatcher = new Agent()

function simulatorUrl(url: string): string {
  if (new URL(url).host !== new URL(config.mediaApiUrl()).host) throw new Error('Call endpoint only reaches the media simulator')
  return url
}

function getDirect(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const call = httpRequest(url, { agent: directAgent }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    call.on('error', reject)
    call.end()
  })
}

const callEndpoint = createAction({
  auth: echoAuth,
  name: 'call_endpoint',
  displayName: 'Call endpoint (test)',
  description: 'Calls the media simulator directly and fails the way pieces do: with the Activepieces HttpError, which keeps only the status, or with a plain error after fetch, which keeps nothing.',
  props: {
    url: Property.ShortText({ displayName: 'URL', required: true }),
    client: Property.ShortText({ displayName: 'Client: activepieces or fetch', required: true }),
  },
  async run({ propsValue }) {
    const url = simulatorUrl(propsValue.url)
    if (propsValue.client === 'fetch') {
      const response = await fetch(url, { dispatcher: directDispatcher })
      if (!response.ok) throw new Error('The endpoint rejected the call')
      return response.json()
    }
    const response = await getDirect(url)
    if (response.status >= 400) throw new HttpError(undefined, { response: { status: response.status, data: response.body } } as ConstructorParameters<typeof HttpError>[1])
    return JSON.parse(response.body)
  },
})

const generateImageSim = createAction({
  auth: echoAuth,
  name: 'generate_image_sim',
  displayName: 'Generate image against the simulator (test)',
  description: 'Runs the OpenRouter image generation code against the media simulator instead of OpenRouter.',
  props: {
    model: Property.ShortText({ displayName: 'Model', required: true }),
    prompt: Property.LongText({ displayName: 'Prompt', required: true }),
    images: Property.Array({ displayName: 'Images', required: false }),
  },
  async run({ auth, propsValue, files, project }) {
    return generateImages(
      { apiKey: auth.secret_text, model: propsValue.model, prompt: propsValue.prompt, images: propsValue.images, accountId: project.id, writeFile: (file) => files.write(file) },
      { baseUrl: `${config.mediaApiUrl()}/sim/openrouter`, dispatcher: directDispatcher },
    )
  },
})

export const echoAuthPiece = createPiece({
  displayName: 'Echo (credentials test)',
  description: 'Test-only piece that proves a stored connection is decrypted and used by the engine, plus delay and failure simulators',
  logoUrl: 'https://cdn.activepieces.com/pieces/http.png',
  authors: ['imagekit-uat'],
  auth: echoAuth,
  actions: [whoAmI, delay, rateLimited, flaky, flakySafe, generate, measure, callEndpoint, generateImageSim],
  triggers: [],
})
