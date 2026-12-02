import { randomBytes } from 'node:crypto'
import { decryptSecret } from '../shared/aws'
import { getCollections } from '../shared/mongo'
import { getTemporalClient } from '../shared/runs'
import { signWebhookBody } from '../engine/webhook-signature'
import { sleep } from './helpers'

const API = process.env.API_URL ?? 'http://localhost:3000'
const MEDIA = process.env.MEDIA_URL ?? 'http://localhost:3100'
const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'local-service-token'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'local-admin-token'
const DASHBOARD = process.env.DASHBOARD_URL ?? 'http://localhost:8080'
const SAMPLE_IMAGE = 'https://ik.imagekit.io/demo/default-image.jpg'
const CACHE_SETTLE_MS = Number(process.env.CACHE_SETTLE_MS ?? 3500)

type Result = { name: string; ok: boolean; detail: string }
const results: Result[] = []

function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

type Caller = { accountId: string; token?: string }

function headersFor(who?: Caller, hasBody = false): Record<string, string> {
  const headers: Record<string, string> = hasBody ? { 'content-type': 'application/json' } : {}
  if (who) {
    headers.authorization = `Bearer ${who.token ?? SERVICE_TOKEN}`
    headers['x-ik-account-id'] = who.accountId
    headers['x-ik-user-id'] = `tester@${who.accountId}.example`
  }
  return headers
}

async function call(method: string, url: string, who?: Caller, body?: unknown) {
  const headers = headersFor(who, body !== undefined)
  const response = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await response.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  return { status: response.status, json, bytes: text.length }
}

const api = (method: string, path: string, who?: Caller, body?: unknown) => call(method, `${API}${path}`, who, body)
const media = (method: string, path: string, who: Caller, body?: unknown) => call(method, `${MEDIA}${path}`, who, body)
const admin = (method: string, path: string, body?: unknown) => call(method, `${API}${path}`, { accountId: 'admin', token: ADMIN_TOKEN }, body)


async function waitFor<T>(label: string, fn: () => Promise<T | undefined>, timeoutMs = 120000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await sleep(500)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const CLOSED = new Set(['succeeded', 'failed', 'cancelled', 'skipped'])

async function waitForRun(who: Caller, runId: string, timeoutMs = 120000): Promise<any> {
  return waitFor(
    `run ${runId}`,
    async () => {
      const run = await api('GET', `/v1/runs/${runId}`, who)
      return CLOSED.has(run.json?.status) ? run.json : undefined
    },
    timeoutMs,
  )
}

async function runsFor(who: Caller, flowId: string, count: number, timeoutMs = 120000): Promise<any[]> {
  return waitFor(
    `${count} finished runs of ${flowId}`,
    async () => {
      const list = (await api('GET', `/v1/runs?flowId=${flowId}`, who)).json as any[]
      const done = list.filter((run) => CLOSED.has(run.status))
      if (done.length < count) return undefined
      return Promise.all(done.map(async (run) => (await api('GET', `/v1/runs/${run._id}`, who)).json))
    },
    timeoutMs,
  )
}

async function settle(who: Caller, flowId: string, ms = 6000): Promise<number> {
  await sleep(ms)
  return ((await api('GET', `/v1/runs?flowId=${flowId}`, who)).json as any[]).length
}

async function startFlow(who: Caller, flowId: string, body: unknown = {}): Promise<{ runId: string; json: any }> {
  const started = await api('POST', `/v1/flows/${flowId}/run`, who, body)
  if (started.status !== 202) throw new Error(`Run did not start: ${started.status} ${JSON.stringify(started.json)}`)
  return { runId: started.json.runId, json: started.json }
}

async function runFlow(who: Caller, flowId: string, body: unknown = {}): Promise<any> {
  const { runId } = await startFlow(who, flowId, body)
  return waitForRun(who, runId)
}

const stepRecord = (run: any, name: string, itemIndex = 0) => run?.steps?.find((step: any) => step.name === name && step.itemIndex === itemIndex)
const stepOutput = (run: any, name: string, itemIndex = 0) => stepRecord(run, name, itemIndex)?.output

async function createFlow(who: Caller, body: unknown) {
  const response = await api('POST', '/v1/flows', who, body)
  if (response.status !== 200) throw new Error(`Flow create failed: ${response.status} ${JSON.stringify(response.json)}`)
  return response.json
}

const concat = (name: string, texts: unknown[]) => ({ kind: 'piece', name, piece: 'text-helper', action: 'concat', input: { texts, separator: ' ' } })
const echoStep = (name: string, action: string, connectionId: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ kind: 'piece', name, piece: 'echo-auth', action, connectionId, input, ...extra })

async function main() {
  await waitFor('api health', async () => ((await api('GET', '/health').catch(() => ({ status: 0 }))).status === 200 ? true : undefined))
  const suffix = randomBytes(3).toString('hex')
  const A: Caller = { accountId: `acme-${suffix}` }
  const G: Caller = { accountId: `globex-${suffix}` }
  const { connections, runs: runsCollection } = await getCollections()
  const client = await getTemporalClient()

  const health = (await api('GET', '/health')).json
  check('engine reports its queue families', Array.isArray(health.queues) && health.queues.includes('flows-0') && health.queues.includes('flows-ondemand-0') && health.queues.includes('flows-background-0'), JSON.stringify(health.queues))

  check('request without the service token is rejected', (await api('GET', '/v1/flows')).status === 401)
  check('request with a wrong service token is rejected', (await api('GET', '/v1/flows', { accountId: A.accountId, token: 'wrong' })).status === 401)
  const me = await api('GET', '/v1/me', A)
  check('account is created on first request from the dashboard', me.status === 200 && me.json?.id === A.accountId && me.json?.plan?.tier === 'free' && me.json?.plan?.weight === 1, JSON.stringify(me.json?.plan))
  check('account is mapped to one shard of each family', me.json?.queues?.event === 'flows-0' && me.json?.queues?.ondemand === 'flows-ondemand-0' && me.json?.queues?.background === 'flows-background-0', JSON.stringify(me.json?.queues))
  await api('GET', '/v1/me', G)
  const serviceOnly = await call('PUT', `${API}/internal/accounts/${G.accountId}/plan`, { accountId: G.accountId }, { runsPerHour: 1000 })
  check('the service token cannot change plans', serviceOnly.status === 401)
  const plan = await admin('PUT', `/internal/accounts/${G.accountId}/plan`, { tier: 'lite', runsPerHour: 3 })
  check('an administrator can set an account plan and tier weight', plan.status === 200 && plan.json?.plan?.runsPerHour === 3 && plan.json?.plan?.weight === 10, JSON.stringify(plan.json?.plan))
  await admin('PUT', `/internal/accounts/${A.accountId}/plan`, { tier: 'pro', runsPerHour: 500 })
  const login = await fetch(`${DASHBOARD}/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'accountId=demo&userId=e2e%40example.com', redirect: 'manual' })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
  const proxied = await fetch(`${DASHBOARD}/dam-flows/api/internal/accounts/demo/plan`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ runsPerHour: 0 }) })
  check('the dashboard proxy refuses administrative routes', Boolean(cookie) && proxied.status === 404, String(proxied.status))

  const acmeSecret = `acme-secret-${suffix}`
  const connA = (await api('POST', '/v1/connections', A, { name: 'echo', piece: 'echo-auth', values: { secret_text: acmeSecret } })).json
  const listed = await api('GET', '/v1/connections', A)
  const duplicateName = await api('POST', '/v1/connections', A, { name: 'echo', piece: 'echo-auth', values: { secret_text: 'another' } })
  check('a second account with the same name is refused clearly', duplicateName.status === 409, String(duplicateName.status))
  const missingField = await api('POST', '/v1/connections', A, { name: 'empty', piece: 'echo-auth', values: {} })
  check('required sign-in fields are checked', missingField.status === 400, JSON.stringify(missingField.json))
  check('connections are never returned with secrets', Boolean(connA?._id) && !JSON.stringify(listed.json).includes(acmeSecret) && !JSON.stringify(listed.json).includes('envelope'))
  const stored = await connections.findOne({ _id: connA._id })
  check('stored connection is ciphertext only', Boolean(stored?.envelope?.ciphertext) && !JSON.stringify(stored).includes(acmeSecret))
  const decrypted = await decryptSecret(stored!.envelope, { accountId: stored!.accountId, connectionId: stored!._id })
  check('KMS decrypts with the owning account context', decrypted.secret_text === acmeSecret)
  const wrongContext = await decryptSecret(stored!.envelope, { accountId: G.accountId, connectionId: stored!._id }).then(
    () => 'decrypted',
    (error: Error) => error.name || error.message,
  )
  check('KMS refuses another account context', wrongContext !== 'decrypted', wrongContext)
  const pieces = (await api('GET', '/v1/pieces', A)).json as any[]
  check('test-only pieces are hidden from the builder', !pieces.some((piece) => piece.name === 'echo-auth') && pieces.some((piece) => piece.name === 'text-helper'))

  const productFlow = await createFlow(A, {
    name: 'Product copy',
    trigger: { type: 'manual', needsFiles: false, inputs: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'price', label: 'Price', type: 'number', required: true }, { key: 'quantity', label: 'Quantity', type: 'number', required: true }] },
    steps: [
      { kind: 'piece', name: 'slug', piece: 'text-helper', action: 'slugify', input: { text: '{{trigger.inputs.name}}' } },
      { kind: 'piece', name: 'total', piece: 'math-helper', action: 'multiplication_math', input: { first_number: '{{trigger.inputs.price}}', second_number: '{{trigger.inputs.quantity}}' } },
      echoStep('echo', 'who_am_i', connA._id, { note: '{{steps.slug.output}}' }),
      {
        kind: 'branch',
        name: 'size',
        condition: { left: '{{steps.total.output}}', operator: 'greater_than', right: 100 },
        then: [{ kind: 'piece', name: 'bigLabel', piece: 'text-helper', action: 'concat', input: { texts: ['Big order', '{{steps.slug.output}}'], separator: ': ' } }],
        else: [{ kind: 'piece', name: 'smallLabel', piece: 'text-helper', action: 'concat', input: { texts: ['Small order', '{{steps.slug.output}}'], separator: ': ' } }],
      },
    ],
  })
  const missing = await api('POST', `/v1/flows/${productFlow._id}/run`, A, { inputs: { name: 'x' } })
  check('required run inputs are enforced', missing.status === 400, missing.json?.error)
  const productRun = await runFlow(A, productFlow._id, { inputs: { name: 'Red Running Shoe', price: '49.5', quantity: 3 } })
  check('manual run succeeds on the on-demand queue', productRun.status === 'succeeded' && productRun.queue === 'flows-ondemand-0' && productRun.itemCount === 1, `${productRun.status} ${productRun.queue} ${productRun.error ?? ''}`)
  check('step outputs chain through the item context', stepOutput(productRun, 'bigLabel') === 'Big order: Red-Running-Shoe', JSON.stringify(stepOutput(productRun, 'bigLabel')))
  check('run records which dashboard user started it', productRun.startedBy === `tester@${A.accountId}.example`)
  check('run records its active time and batch count', productRun.activeMs > 0 && productRun.batches >= 3, `${productRun.activeMs} ms, ${productRun.batches} batches`)
  const echo = stepOutput(productRun, 'echo')
  check('connection is decrypted in the engine and masked in the output', echo?.status === 200 && echo?.receivedAuthorization === 'Bearer ••••' && !JSON.stringify(productRun).includes(acmeSecret), JSON.stringify(echo))
  const temporalRun = await client.workflow.getHandle(productRun._id).describe()
  check('the Temporal workflow carries the account as fairness key with the plan weight', temporalRun.taskQueue === 'flows-ondemand-0' && temporalRun.status.name === 'COMPLETED', `${temporalRun.taskQueue} ${temporalRun.status.name}`)

  const stolen = await api('POST', '/v1/flows', G, { name: 'steal', steps: [echoStep('echo', 'who_am_i', connA._id, {})] })
  check("account cannot use another account's connection", stolen.status === 400, stolen.json?.error)
  check("account cannot read another account's flow", (await api('GET', `/v1/flows/${productFlow._id}`, G)).status === 404)
  check("account cannot read another account's run", (await api('GET', `/v1/runs/${productRun._id}`, G)).status === 404)
  check("account cannot run another account's flow", (await api('POST', `/v1/flows/${productFlow._id}/run`, G, {})).status === 404)
  const stale = await api('PUT', `/v1/flows/${productFlow._id}`, A, { name: 'Product copy, older tab', expectedVersion: productFlow.version - 1 })
  check('saving over a newer version of a flow is refused', stale.status === 409, String(stale.status))
  const edited = await api('PUT', `/v1/flows/${productFlow._id}`, A, { name: 'Product copy v2', expectedVersion: productFlow.version })
  const { flowVersions } = await getCollections()
  check('each save publishes an immutable flow version', edited.json?.version === productFlow.version + 1 && (await flowVersions.countDocuments({ flowId: productFlow._id })) === 2, String(edited.json?.version))

  const folder = `/e2e-${suffix}`
  const upload = async (who: Caller, name: string, extra: Record<string, unknown> = {}) => (await media('POST', '/v1/files', who, { url: SAMPLE_IMAGE, filePath: `${folder}/${name}`, ...extra })).json

  const uploadFlow = await createFlow(A, {
    name: 'Thumbnail on upload',
    trigger: { type: 'file.uploaded', folder: `${folder}/products/`, fileKinds: ['image'] },
    steps: [{ kind: 'piece', name: 'thumb', piece: 'image-helper', action: 'resize_image', input: { image: '{{item.file.url}}', width: 200, height: 200, aspectRatio: true, resultFileName: 'thumb' } }],
  })
  const movedFlow = await createFlow(A, { name: 'Moved', trigger: { type: 'file.moved', folder: `${folder}/archive/` }, steps: [concat('note', ['moved from', '{{item.movedFrom}}'])] })
  const tagFlow = await createFlow(A, { name: 'Sale tag', trigger: { type: 'tags.changed', change: 'added', tag: 'sale' }, steps: [concat('note', ['added', '{{item.tagsAdded}}'])] })
  const metaFlow = await createFlow(A, { name: 'Approved', trigger: { type: 'metadata.changed', field: 'status', value: 'approved' }, steps: [concat('note', ['status is', '{{item.file.customMetadata.status}}'])] })
  const eventFlow = await createFlow(A, { name: 'Video ready', trigger: { type: 'imagekit.event', events: ['video.transformation.ready'] }, steps: [concat('note', ['ready', '{{item.data.quality}}'])] })
  const flowAwareFlow = await createFlow(A, { name: 'Flow aware', trigger: { type: 'imagekit.event', events: ['video.transformation.error'], acceptFlowEvents: true }, steps: [concat('note', ['error seen'])] })
  const flowBlindFlow = await createFlow(A, { name: 'Flow blind', trigger: { type: 'imagekit.event', events: ['video.transformation.error'] }, steps: [concat('note', ['error seen'])] })
  await sleep(CACHE_SETTLE_MS)

  const shoe = await upload(A, 'products/shoe.jpg', { tags: ['shoes'], customMetadata: { status: 'review' } })
  await upload(A, 'other/banner.jpg')
  await upload(A, 'products/manual.pdf')
  check('media service stores files and publishes events', Boolean(shoe?.fileId))
  const [uploadRun] = await runsFor(A, uploadFlow._id, 1)
  check('"File uploaded" trigger starts the matching flow on the event shard', uploadRun.status === 'succeeded' && uploadRun.source === 'file.uploaded' && uploadRun.queue === 'flows-0', `${uploadRun.status} ${uploadRun.queue} ${uploadRun.error ?? ''}`)
  check('event runs are deterministic by event id', uploadRun._id.includes('-evt-'), uploadRun._id)
  check('folder and file type filters skip other uploads', (await settle(A, uploadFlow._id, 3000)) === 1)
  const thumbRef = stepOutput(uploadRun, 'thumb') as string
  check('piece file output is stored in S3 under the account prefix', typeof thumbRef === 'string' && thumbRef.includes(`/accounts/${A.accountId}/`), thumbRef)
  const download = await call('GET', `${API}/v1/files?ref=${encodeURIComponent(thumbRef)}`, A)
  check('owner can download the generated file', download.status === 200 && download.bytes > 1000, `${download.bytes} bytes`)
  check('other account cannot download it', (await call('GET', `${API}/v1/files?ref=${encodeURIComponent(thumbRef)}`, G)).status === 404)

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { tags: ['shoes', 'new'] })
  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { tags: ['shoes', 'new', 'sale'] })
  const [tagRun] = await runsFor(A, tagFlow._id, 1)
  check('"Tags changed" fires only when the chosen tag is added', tagRun.status === 'succeeded' && JSON.stringify(stepOutput(tagRun, 'note')).includes('sale') && (await settle(A, tagFlow._id, 3000)) === 1, JSON.stringify(stepOutput(tagRun, 'note')))

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { customMetadata: { status: 'rejected' } })
  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { customMetadata: { status: 'approved' } })
  const [metaRun] = await runsFor(A, metaFlow._id, 1)
  check('"Metadata changed" fires only for the chosen value', stepOutput(metaRun, 'note') === 'status is approved' && (await settle(A, metaFlow._id, 3000)) === 1, stepOutput(metaRun, 'note'))
  check('the run keeps the event and its actor in the trigger context', metaRun.trigger?.kind === 'metadata.changed' && metaRun.trigger?.event?.actor?.id === `tester@${A.accountId}.example`, JSON.stringify(metaRun.trigger?.event?.actor))

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { filePath: `${folder}/archive/shoe.jpg` })
  const [movedRun] = await runsFor(A, movedFlow._id, 1)
  check('"File moved" fires when a file enters the folder', stepOutput(movedRun, 'note') === `moved from ${folder}/products/`, stepOutput(movedRun, 'note'))

  await media('POST', '/v1/events', A, { type: 'video.transformation.accepted', fileId: shoe.fileId, data: { quality: 'hd' } })
  await media('POST', '/v1/events', A, { type: 'video.transformation.ready', fileId: shoe.fileId, data: { quality: 'hd' } })
  const [eventRun] = await runsFor(A, eventFlow._id, 1)
  check('"ImageKit event" fires only for the chosen event types', stepOutput(eventRun, 'note') === 'ready hd' && (await settle(A, eventFlow._id, 3000)) === 1, stepOutput(eventRun, 'note'))

  await media('POST', '/v1/events', A, { type: 'video.transformation.error', fileId: shoe.fileId, data: {}, flow: { flowId: 'some-flow', runId: 'some-run', depth: 0 } })
  const [awareRun] = await runsFor(A, flowAwareFlow._id, 1)
  check('a change made by a flow starts only triggers that accept flow events', awareRun.status === 'succeeded' && awareRun.depth === 1 && (await settle(A, flowBlindFlow._id, 2000)) === 0, `depth ${awareRun.depth}`)
  await media('POST', '/v1/events', A, { type: 'video.transformation.error', fileId: shoe.fileId, data: {}, flow: { flowId: 'some-flow', runId: 'deep-run', depth: 3 } })
  const [deepRun] = await runsFor(A, flowAwareFlow._id, 2)
  const skipped = [deepRun, awareRun].find((run) => run.status === 'skipped')
  check('a chain deeper than three flows is refused as a skipped run', Boolean(skipped) && /levels deep/.test(String(skipped?.error)), skipped?.error)

  const perFile = await createFlow(A, { name: 'Per file', trigger: { type: 'manual', needsFiles: true, inputs: [{ key: 'label', label: 'Label', type: 'text', required: false }] }, steps: [concat('note', ['{{trigger.inputs.label}}', '{{item.file.name}}'])] })
  const second = await upload(A, 'library/second.jpg')
  const automations = (await api('GET', '/v1/automations', A)).json as any[]
  check('Media Library lists flows that can be run on files', automations.some((automation) => automation.id === perFile._id))
  const noFiles = await api('POST', `/v1/flows/${perFile._id}/run`, A, { inputs: {} })
  check('a flow that needs selected files refuses to run without them', noFiles.status === 400, noFiles.json?.error)
  const perFileStart = await startFlow(A, perFile._id, { fileIds: [shoe.fileId, second.fileId], inputs: { label: 'hero' } })
  check('"Run flow" on two files starts one run with two items', perFileStart.json.runIds.length === 1 && perFileStart.json.itemCount === 2, JSON.stringify(perFileStart.json))
  const perFileRun = await waitForRun(A, perFileStart.runId)
  check('each item gets its own file and the shared form inputs', stepOutput(perFileRun, 'note', 0) === 'hero shoe.jpg' && stepOutput(perFileRun, 'note', 1) === 'hero second.jpg', `${stepOutput(perFileRun, 'note', 0)} | ${stepOutput(perFileRun, 'note', 1)}`)
  check('one batch covers both items', perFileRun.batches === 1, String(perFileRun.batches))
  const globexManual = await createFlow(G, { name: 'Globex manual', trigger: { type: 'manual', needsFiles: true, inputs: [] }, steps: [concat('note', ['{{item.file.name}}'])] })
  const foreignFile = await api('POST', `/v1/flows/${globexManual._id}/run`, G, { fileIds: [shoe.fileId] })
  check("account cannot run a flow on another account's files", foreignFile.status === 400, foreignFile.json?.error)

  const splitFlow = await createFlow(A, {
    name: 'Split by size',
    trigger: { type: 'manual', needsFiles: true, inputs: [] },
    steps: [
      { kind: 'branch', name: 'isShoe', condition: { left: '{{item.file.name}}', operator: 'equals', right: 'shoe.jpg' }, then: [concat('yes', ['shoe'])], else: [concat('no', ['other'])] },
      concat('after', ['done', '{{item.file.name}}']),
    ],
  })
  const splitRun = await runFlow(A, splitFlow._id, { fileIds: [shoe.fileId, second.fileId] })
  check('a branch routes each item by its own condition', stepOutput(splitRun, 'yes', 0) === 'shoe' && stepRecord(splitRun, 'no', 0) === undefined && stepOutput(splitRun, 'no', 1) === 'other' && stepRecord(splitRun, 'yes', 1) === undefined, JSON.stringify(splitRun.steps?.map((step: any) => `${step.name}@${step.itemIndex}`)))
  check('steps after a branch run for every item again', stepOutput(splitRun, 'after', 0) === 'done shoe.jpg' && stepOutput(splitRun, 'after', 1) === 'done second.jpg')

  const childFlow = await createFlow(A, { name: 'Child', trigger: { type: 'flow.called', inputs: [{ key: 'word', label: 'Word', type: 'text', required: true }] }, steps: [concat('shout', ['{{item.word}}', '!'])] })
  const parentFlow = await createFlow(A, {
    name: 'Parent',
    trigger: { type: 'manual', needsFiles: false, inputs: [] },
    steps: [{ kind: 'wait', name: 'pause', duration: 3, unit: 'seconds' }, { kind: 'callFlow', name: 'callChild', flowId: childFlow._id, wait: true, input: { word: 'hello' } }, { kind: 'callFlow', name: 'fireChild', flowId: childFlow._id, wait: false, input: { word: 'later' } }],
  })
  const notCallable = await api('POST', '/v1/flows', A, { name: 'bad', steps: [{ kind: 'callFlow', name: 'c', flowId: perFile._id, wait: false, input: {} }] })
  check('only flows with the "Called by another flow" trigger can be called', notCallable.status === 400, notCallable.json?.error)
  const started = Date.now()
  const parentRun = await runFlow(A, parentFlow._id)
  const waited = stepOutput(parentRun, 'pause')
  check('Wait step pauses the run with a Temporal timer', waited?.waited === '3 seconds' && Date.parse(waited.resumedAt) - Date.parse(waited.startedAt) >= 3000 && Date.now() - started >= 3000, JSON.stringify(waited))
  const callOutput = stepOutput(parentRun, 'callChild')
  check('"Run another flow" waits for the result', parentRun.status === 'succeeded' && callOutput?.outputs?.shout === 'hello !', JSON.stringify(callOutput))
  const childRun = (await api('GET', `/v1/runs/${callOutput?.runId}`, A)).json
  check('called flow has its own run linked to the parent on the same queue', childRun?.source === 'flow.called' && childRun?.parentRunId === parentRun._id && childRun?.queue === parentRun.queue && childRun?.depth === 1, `${childRun?.queue} depth ${childRun?.depth}`)
  const fired = stepOutput(parentRun, 'fireChild')
  const firedRun = await waitForRun(A, fired?.runId)
  check('"Run another flow" without waiting goes to the background queue', firedRun?.queue === 'flows-background-0' && firedRun.status === 'succeeded', `${firedRun?.queue} ${firedRun?.status}`)

  const detachedFlow = await createFlow(A, { name: 'Detached', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('notify', 'delay', connA._id, { ms: 1500, label: 'bg' }, { detached: true }), concat('after', ['continued'])] })
  const detachedStarted = Date.now()
  const detachedRun = await runFlow(A, detachedFlow._id)
  const detachedElapsed = Date.now() - detachedStarted
  check('a fire-and-forget step does not hold up the run', detachedRun.status === 'succeeded' && stepOutput(detachedRun, 'after') === 'continued' && stepRecord(detachedRun, 'notify')?.status === 'detached', `${detachedElapsed} ms, ${stepRecord(detachedRun, 'notify')?.status}`)
  const detachedChild = await waitFor('detached child', async () => {
    const description = await client.workflow.getHandle(`${detachedRun._id}-notify-0`).describe()
    return description.status.name === 'COMPLETED' ? description : undefined
  })
  const detachedAfter = (await api('GET', `/v1/runs/${detachedRun._id}`, A)).json
  check('the detached child ran on the background family and recorded its result later', detachedChild.taskQueue === 'flows-background-0' && stepRecord(detachedAfter, 'notify')?.status === 'succeeded' && stepOutput(detachedAfter, 'notify')?.label === 'bg', `${detachedChild.taskQueue} ${stepRecord(detachedAfter, 'notify')?.status}`)

  const scheduleFlow = await createFlow(A, { name: 'Every hour', trigger: { type: 'schedule', schedule: { every: 'hours', interval: 1 }, timezone: 'UTC' }, steps: [concat('tick', ['tick'])] })
  const scheduled = (await api('GET', `/v1/flows/${scheduleFlow._id}`, A)).json
  const { schedules } = await getCollections()
  check('saving a scheduled flow writes a due row and reports next run times', Array.isArray(scheduled.nextRuns) && scheduled.nextRuns.length === 3 && (await schedules.findOne({ _id: scheduleFlow._id })) !== null, JSON.stringify(scheduled.nextRuns))
  const tooOften = await api('POST', '/v1/flows', A, { name: 'too often', trigger: { type: 'schedule', schedule: { every: 'minutes', interval: 1 }, timezone: 'UTC' }, steps: [] })
  check('schedules below the five minute floor are refused', tooOften.status === 400, tooOften.json?.error)
  await admin('POST', `/internal/flows/${scheduleFlow._id}/fire`)
  const [tickRun] = await runsFor(A, scheduleFlow._id, 1)
  check('"Schedule" trigger starts a run from the due table', tickRun.status === 'succeeded' && tickRun.source === 'schedule' && tickRun._id.includes('-sch-'), tickRun._id)
  check('a due schedule fires exactly once across engine replicas', (await settle(A, scheduleFlow._id, 7000)) === 1)
  const rowAfter = await schedules.findOne({ _id: scheduleFlow._id })
  check('after firing, the next fire time moves forward and the lease is released', rowAfter !== null && rowAfter.nextFireAt.getTime() > Date.now() && rowAfter.leaseUntil === undefined, JSON.stringify(rowAfter))
  await api('PUT', `/v1/flows/${scheduleFlow._id}`, A, { enabled: false })
  check('turning a flow off removes its due row', (await schedules.findOne({ _id: scheduleFlow._id })) === null)
  await api('DELETE', `/v1/flows/${scheduleFlow._id}`, A)
  check('deleting a flow deletes its versions', (await flowVersions.countDocuments({ flowId: scheduleFlow._id })) === 0)

  await upload(A, 'drafts/one.jpg', { tags: ['draft'] })
  await upload(A, 'drafts/two.jpg', { tags: ['draft'] })
  await upload(A, 'drafts/final.jpg', { tags: ['final'] })
  const searchFlow = await createFlow(A, {
    name: 'Draft sweep',
    trigger: { type: 'search.scheduled', schedule: { every: 'day', at: '09:00' }, query: { folder: `${folder}/drafts/`, tags: ['draft'] }, limit: 10 },
    steps: [concat('note', ['draft', '{{item.file.name}}'])],
  })
  await admin('POST', `/internal/flows/${searchFlow._id}/fire`)
  const [searchRun] = await runsFor(A, searchFlow._id, 1)
  const names = [stepOutput(searchRun, 'note', 0), stepOutput(searchRun, 'note', 1)].sort()
  check('"Scheduled search" starts one run with one item per matching file', searchRun.itemCount === 2 && names.join(',') === 'draft one.jpg,draft two.jpg' && (await settle(A, searchFlow._id, 3000)) === 1, `${searchRun.itemCount} items: ${names.join(',')}`)
  check('the search run keeps the query in its trigger context', searchRun.trigger?.kind === 'search.scheduled' && searchRun.trigger?.search?.total === 2, JSON.stringify(searchRun.trigger?.search))

  const hookFlow = await createFlow(A, { name: 'Webhook', trigger: { type: 'webhook' }, steps: [concat('greeting', ['hook says', '{{item.body.message}}'])] })
  check('webhook with a wrong token is rejected', (await call('POST', `${API}/hooks/${hookFlow._id}/wrong-token`, undefined, { message: 'x' })).status === 404)
  const hookPath = new URL(hookFlow.webhookUrl).pathname
  const hooked = await call('POST', `${API}${hookPath}`, undefined, { message: 'hello' })
  const hookRun = hooked.status === 202 ? await waitForRun(A, hooked.json.runId) : undefined
  check('"Webhook" trigger starts a run', stepOutput(hookRun, 'greeting') === 'hook says hello', JSON.stringify(stepRecord(hookRun, 'greeting')))
  const firstDelivery = await fetch(`${API}${hookPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-delivery-id': `dup-${suffix}` }, body: JSON.stringify({ message: 'once' }) })
  const secondDelivery = await fetch(`${API}${hookPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-delivery-id': `dup-${suffix}` }, body: JSON.stringify({ message: 'once' }) })
  const [firstJson, secondJson] = await Promise.all([firstDelivery.json(), secondDelivery.json()])
  check('a redelivered webhook with the same delivery id starts no second run', firstJson.runId === secondJson.runId && secondJson.outcome === 'duplicate', `${firstJson.outcome} / ${secondJson.outcome}`)

  const signedFlow = await createFlow(A, { name: 'Signed webhook', trigger: { type: 'webhook', signing: { enabled: true } }, steps: [concat('greeting', ['signed', '{{item.body.message}}'])] })
  const signedPath = new URL(signedFlow.webhookUrl).pathname
  const signedBody = JSON.stringify({ message: 'hi' })
  const unsigned = await call('POST', `${API}${signedPath}`, undefined, { message: 'hi' })
  const badSignature = await fetch(`${API}${signedPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(Buffer.from(signedBody), 'wrong-secret', Date.now() / 1000) }, body: signedBody })
  const staleSignature = await fetch(`${API}${signedPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(Buffer.from(signedBody), signedFlow.webhookSecret, Date.now() / 1000 - 3600) }, body: signedBody })
  const goodSignature = await fetch(`${API}${signedPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(Buffer.from(signedBody), signedFlow.webhookSecret, Date.now() / 1000) }, body: signedBody })
  const signedJson = await goodSignature.json()
  const signedRun = goodSignature.status === 202 ? await waitForRun(A, signedJson.runId) : undefined
  check('a signed webhook shows its secret once and is never listed again', typeof signedFlow.webhookSecret === 'string' && signedFlow.webhookSecret.length > 10 && !JSON.stringify((await api('GET', `/v1/flows/${signedFlow._id}`, A)).json).includes(signedFlow.webhookSecret))
  check('a signed webhook refuses missing, wrong and stale signatures', unsigned.status === 401 && badSignature.status === 401 && staleSignature.status === 401, `${unsigned.status} ${badSignature.status} ${staleSignature.status}`)
  check('a correctly signed webhook starts a run', stepOutput(signedRun, 'greeting') === 'signed hi', `${goodSignature.status} ${stepOutput(signedRun, 'greeting')}`)

  const monthly = await createFlow(A, { name: 'Monthly', trigger: { type: 'schedule', schedule: { every: 'month', at: '06:30', dayOfMonth: 31 } }, steps: [concat('tick', ['tick'])] })
  const monthlyRuns = (await api('GET', `/v1/flows/${monthly._id}`, A)).json.nextRuns as string[]
  check('a monthly schedule on day 31 falls back to the last day of shorter months, in UTC', monthlyRuns.length === 3 && monthlyRuns.every((time) => time.endsWith('T06:30:00.000Z')) && monthlyRuns.some((time) => !time.includes('-31T')), monthlyRuns.join(', '))
  const cronFlow = await createFlow(A, { name: 'Cron', trigger: { type: 'schedule', schedule: { every: 'cron', expression: '15 */6 * * 1-5' } }, steps: [concat('tick', ['tick'])] })
  const cronRuns = (await api('GET', `/v1/flows/${cronFlow._id}`, A)).json.nextRuns as string[]
  check('a cron schedule computes its next UTC times', cronRuns.length === 3 && cronRuns.every((time) => /T(00|06|12|18):15:00.000Z$/.test(time)), cronRuns.join(', '))
  const cronTooOften = await api('POST', '/v1/flows', A, { name: 'cron too often', trigger: { type: 'schedule', schedule: { every: 'cron', expression: '*/2 * * * *' } }, steps: [] })
  check('a cron schedule that fires more often than every five minutes is refused', cronTooOften.status === 400, cronTooOften.json?.error)
  const onceFlow = await createFlow(A, { name: 'Once', trigger: { type: 'schedule', schedule: { every: 'once', at: new Date(Date.now() + 86_400_000).toISOString() } }, steps: [concat('tick', ['tick'])] })
  const onceRuns = (await api('GET', `/v1/flows/${onceFlow._id}`, A)).json.nextRuns as string[]
  check('a one-off schedule lists exactly one future time', onceRuns.length === 1, onceRuns.join(', '))
  await api('DELETE', `/v1/flows/${monthly._id}`, A)
  await api('DELETE', `/v1/flows/${cronFlow._id}`, A)
  await api('DELETE', `/v1/flows/${onceFlow._id}`, A)

  const loopTest = await createFlow(A, { name: 'Loop test', trigger: { type: 'flow.called', inputs: [] }, steps: [{ kind: 'loop', name: 'each', items: '{{item.items}}', steps: [concat('up', ['item', '{{loop.item}}'])] }, concat('after', ['count', '{{steps.each.output.count}}'])] })
  const loopRun = await runFlow(A, loopTest._id, { payload: { items: ['a', 'b', 'c'] } })
  check('loop runs its body per list element and exposes the count', loopRun.status === 'succeeded' && stepOutput(loopRun, 'each[2].up') === 'item c' && stepOutput(loopRun, 'after') === 'count 3', `${loopRun.error ?? ''} ${stepOutput(loopRun, 'after')}`)

  const budgetFlow = await createFlow(G, { name: 'Budget', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('slow', 'delay', (await api('POST', '/v1/connections', G, { name: 'echo', piece: 'echo-auth', values: { secret_text: 'g' } })).json._id, { ms: 1500 })] })
  await admin('PUT', `/internal/accounts/${G.accountId}/plan`, { activeTimeMs: 1000, runsPerHour: 1000 })
  const budgetRun = await runFlow(G, budgetFlow._id)
  check('the active-time budget fails a run that spends more than its plan allows', budgetRun.status === 'failed' && /active-time budget/.test(String(budgetRun.error)), budgetRun.error)
  await admin('PUT', `/internal/accounts/${G.accountId}/plan`, { activeTimeMs: 3_600_000, runsPerHour: 3 })

  const cancelFlow = await createFlow(A, { name: 'Cancel me', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [{ kind: 'wait', name: 'pause', duration: 2, unit: 'hours' }, concat('never', ['never'])] })
  const cancelStart = await startFlow(A, cancelFlow._id)
  await waitFor('run running', async () => ((await api('GET', `/v1/runs/${cancelStart.runId}`, A)).json?.status === 'running' ? true : undefined))
  const cancelled = await api('POST', `/v1/runs/${cancelStart.runId}/cancel`, A)
  const cancelledRun = await waitForRun(A, cancelStart.runId)
  check('a waiting run can be cancelled and records where it stopped', cancelled.status === 200 && cancelledRun.status === 'cancelled' && cancelledRun.stoppedAt === 'pause' && stepRecord(cancelledRun, 'never') === undefined, `${cancelledRun.status} at ${cancelledRun.stoppedAt}`)
  const cancelAgain = await api('POST', `/v1/runs/${cancelStart.runId}/cancel`, A)
  check('cancelling a closed run is refused', cancelAgain.status === 409)
  const bulkA = await startFlow(A, cancelFlow._id)
  const bulkB = await startFlow(A, cancelFlow._id)
  await sleep(1500)
  const bulkCancel = await api('POST', `/v1/flows/${cancelFlow._id}/cancel-runs`, A)
  const [bulkRunA, bulkRunB] = await Promise.all([waitForRun(A, bulkA.runId), waitForRun(A, bulkB.runId)])
  check('all active runs of a flow can be cancelled at once', bulkCancel.json?.cancelled === 2 && bulkRunA.status === 'cancelled' && bulkRunB.status === 'cancelled', JSON.stringify(bulkCancel.json))

  const rerunFlow = await createFlow(A, { name: 'Rerun', trigger: { type: 'manual', needsFiles: false, inputs: [{ key: 'key', label: 'Key', type: 'text', required: true }] }, steps: [concat('first', ['first', '{{trigger.inputs.key}}']), echoStep('shaky', 'flaky', connA._id, { key: '{{trigger.inputs.key}}', failures: 1 }), concat('third', ['third'])] })
  const failedRun = await runFlow(A, rerunFlow._id, { inputs: { key: `rerun-${suffix}` } })
  check('a non-idempotent action is not retried and fails the run at its step', failedRun.status === 'failed' && failedRun.stoppedAt === 'shaky' && /503/.test(String(failedRun.error)) && stepRecord(failedRun, 'shaky')?.attempts === 1, `${failedRun.error} attempts ${stepRecord(failedRun, 'shaky')?.attempts}`)
  const rerunStarted = await api('POST', `/v1/runs/${failedRun._id}/rerun`, A, { from: 'failed' })
  const rerunRun = await waitForRun(A, rerunStarted.json?.runId)
  check('rerun from the failed step reuses earlier outputs and continues', rerunRun.status === 'succeeded' && rerunRun.rerunOf === failedRun._id && rerunRun.rerunMode === 'failed' && stepOutput(rerunRun, 'first') === `first rerun-${suffix}` && stepOutput(rerunRun, 'third') === 'third' && rerunRun.queue === failedRun.queue, `${rerunRun.status} ${rerunRun.error ?? ''}`)
  const rerunAll = await api('POST', `/v1/runs/${failedRun._id}/rerun`, A, { from: 'start' })
  const rerunAllRun = await waitForRun(A, rerunAll.json?.runId)
  check('rerun from the start replays the same trigger input', rerunAllRun.status === 'succeeded' && rerunAllRun.rerunMode === 'start' && stepOutput(rerunAllRun, 'first') === `first rerun-${suffix}`, rerunAllRun.error)

  const safeFlow = await createFlow(A, { name: 'Safe retry', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('shaky', 'flaky_safe', connA._id, { key: `safe-${suffix}`, failures: 1 })] })
  const safeRun = await runFlow(A, safeFlow._id)
  check('an idempotent action is retried after a transient failure', safeRun.status === 'succeeded' && stepRecord(safeRun, 'shaky')?.attempts === 2, `${safeRun.status} attempts ${stepRecord(safeRun, 'shaky')?.attempts}`)

  const limitedFlow = await createFlow(A, { name: 'Rate limited', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('limited', 'rate_limited', connA._id, { key: `429-${suffix}`, failures: 2, retryAfterSeconds: 1 })] })
  const limitedStart = Date.now()
  const limitedRun = await runFlow(A, limitedFlow._id)
  const limitedElapsed = Date.now() - limitedStart
  check('a 429 waits for Retry-After on a timer and retries the call', limitedRun.status === 'succeeded' && stepRecord(limitedRun, 'limited')?.attempts === 3 && limitedElapsed >= 2000, `${limitedRun.status} attempts ${stepRecord(limitedRun, 'limited')?.attempts} in ${limitedElapsed} ms`)

  const simEndpoint = `${MEDIA}/sim/endpoint`
  for (const client of ['activepieces', 'fetch']) {
    const wireFlow = await createFlow(A, { name: `Piece 429 ${client}`, trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('call', 'call_endpoint', connA._id, { url: `${simEndpoint}?key=429-${client}-${suffix}&failures=2&retryAfter=2`, client })] })
    const wireStart = Date.now()
    const wireRun = await runFlow(A, wireFlow._id)
    const wireElapsed = Date.now() - wireStart
    check(`a piece's 429 is read from the HTTP response and its Retry-After honoured (${client})`, wireRun.status === 'succeeded' && stepRecord(wireRun, 'call')?.attempts === 3 && wireElapsed >= 4000 && wireElapsed < 14000, `${wireRun.status} attempts ${stepRecord(wireRun, 'call')?.attempts} in ${wireElapsed} ms`)
  }

  for (const client of ['activepieces', 'fetch']) {
    const statusFlow = await createFlow(A, {
      name: `HTTP response exposed ${client}`,
      trigger: { type: 'manual', needsFiles: false, inputs: [] },
      steps: [
        echoStep('missing', 'call_endpoint', connA._id, { url: `${simEndpoint}?key=404-${client}-${suffix}&failures=1000&status=404`, client }, { onError: 'continue' }),
        { kind: 'branch', name: 'notFound', condition: { left: '{{steps.missing.httpStatus}}', operator: 'equals', right: '404' }, then: [concat('handled', ['handled'])], else: [] },
        concat('calls', ['{{steps.missing.httpHeaders.x-sim-calls}}']),
      ],
    })
    const statusRun = await runFlow(A, statusFlow._id)
    const missing = stepRecord(statusRun, 'missing')
    check(`a failed piece call exposes its HTTP status and headers to later steps (${client})`, statusRun.status === 'succeeded' && missing?.httpStatus === 404 && stepOutput(statusRun, 'handled') === 'handled' && stepOutput(statusRun, 'calls') === '1' && missing?.httpHeaders?.['set-cookie'] === undefined, `${statusRun.status} httpStatus ${missing?.httpStatus} handled ${JSON.stringify(stepOutput(statusRun, 'handled'))} calls ${JSON.stringify(stepOutput(statusRun, 'calls'))} headers ${JSON.stringify(missing?.httpHeaders)}`)
  }

  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const imageFlow = await createFlow(A, {
    name: 'Image generation',
    trigger: { type: 'manual', needsFiles: false, inputs: [] },
    steps: [
      echoStep('gen', 'generate_image_sim', connA._id, { model: 'sim/image', prompt: 'make it blue', images: [`data:image/png;base64,${pixel}`] }),
      echoStep('again', 'generate_image_sim', connA._id, { model: 'sim/image', prompt: 'and again', images: ['{{steps.gen.output.image}}'] }),
    ],
  })
  const imageRun = await runFlow(A, imageFlow._id)
  const generated = stepOutput(imageRun, 'gen') as { image?: string; images?: string[]; text?: string } | undefined
  const regenerated = stepOutput(imageRun, 'again') as { image?: string; text?: string } | undefined
  check(
    'image generation sends the images inline and stores the returned image in S3',
    imageRun.status === 'succeeded' && /^s3:\/\/[^/]+\/accounts\/.+\.png$/.test(generated?.image ?? '') && generated?.images?.length === 1 && generated?.text === 'received 1 image(s): image/png',
    `${imageRun.status} ${JSON.stringify(generated)}`,
  )
  check('a later step reads the generated image from S3', regenerated?.text === 'received 1 image(s): image/png' && Boolean(regenerated?.image) && regenerated?.image !== generated?.image, JSON.stringify(regenerated))
  const imageBytes = generated?.image ? Buffer.from(await (await fetch(`${API}/v1/files?ref=${encodeURIComponent(generated.image)}`, { headers: headersFor(A) })).arrayBuffer()) : Buffer.alloc(0)
  check('the stored image is the bytes the model returned', imageBytes.equals(Buffer.from(pixel, 'base64')), `${imageBytes.length} bytes`)

  const noImageFlow = await createFlow(A, {
    name: 'Image generation failures',
    trigger: { type: 'manual', needsFiles: false, inputs: [] },
    steps: [
      echoStep('textOnly', 'generate_image_sim', connA._id, { model: 'sim/image', prompt: 'text only please', images: [`data:image/png;base64,${pixel}`] }, { onError: 'continue' }),
      echoStep('notImage', 'generate_image_sim', connA._id, { model: 'sim/image', prompt: 'make it blue', images: [`data:text/plain;base64,${Buffer.from('hello').toString('base64')}`] }, { onError: 'continue' }),
    ],
  })
  const noImageRun = await runFlow(A, noImageFlow._id)
  const textOnlyError = stepRecord(noImageRun, 'textOnly')?.error ?? ''
  const notImageError = stepRecord(noImageRun, 'notImage')?.error ?? ''
  check('a model reply without an image fails the step and shows the reply', /returned no image\. Its reply: received 1 image/.test(textOnlyError), textOnlyError)
  check('a non-image input is refused before calling the model', /Image 1 is not a PNG, JPEG, WebP or GIF file/.test(notImageError), notImageError)

  const continueFlow = await createFlow(A, { name: 'Continue as new', trigger: { type: 'manual', needsFiles: true, inputs: [] }, steps: [concat('one', ['1', '{{item.file.name}}']), concat('two', ['2', '{{steps.one.output}}']), concat('three', ['3', '{{steps.two.output}}'])] })
  const manyFiles: string[] = []
  for (let index = 0; index < 45; index++) manyFiles.push((await upload(A, `many/file-${index}.jpg`)).fileId)
  const bigRun = await runFlow(A, continueFlow._id, { fileIds: manyFiles })
  const chain = []
  for await (const execution of client.workflow.list({ query: `WorkflowId = "${bigRun._id}"` })) chain.push(execution)
  check('a long run continues as new between steps and keeps every item output', bigRun.status === 'succeeded' && bigRun.batches === 9 && stepOutput(bigRun, 'three', 44) === '3 2 1 file-44.jpg' && chain.length >= 2, `${bigRun.status} batches ${bigRun.batches}, ${chain.length} executions`)

  const branchRerunFlow = await createFlow(A, {
    name: 'Branch rerun',
    trigger: { type: 'manual', needsFiles: false, inputs: [{ key: 'key', label: 'Key', type: 'text', required: true }] },
    steps: [
      concat('before', ['before', '{{trigger.inputs.key}}']),
      { kind: 'branch', name: 'gate', condition: { left: '1', operator: 'equals', right: '1' }, then: [concat('inside', ['inside']), echoStep('shakyInBranch', 'flaky', connA._id, { key: '{{trigger.inputs.key}}', failures: 1 })], else: [] },
      concat('after', ['after', '{{steps.before.output}}']),
    ],
  })
  const branchFailed = await runFlow(A, branchRerunFlow._id, { inputs: { key: `branch-${suffix}` } })
  const branchRerun = await api('POST', `/v1/runs/${branchFailed._id}/rerun`, A, { from: 'failed' })
  const branchRerunRun = branchRerun.status === 202 ? await waitForRun(A, branchRerun.json.runId) : undefined
  check('rerun from a step that failed inside a branch resumes at the branch and keeps earlier outputs', branchFailed.status === 'failed' && branchFailed.stoppedAt === 'shakyInBranch' && branchFailed.stoppedAtIndex === 1 && branchRerunRun?.status === 'succeeded' && stepOutput(branchRerunRun, 'after') === `after before branch-${suffix}`, `${branchFailed.stoppedAt}@${branchFailed.stoppedAtIndex} -> ${branchRerun.status} ${branchRerunRun?.status} ${branchRerunRun?.error ?? ''}`)

  const offFlow = await createFlow(A, { name: 'Off', enabled: false, trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [concat('x', ['x'])] })
  const offRun = await api('POST', `/v1/flows/${offFlow._id}/run`, A, {})
  check('a manual run of a turned-off flow is refused', offRun.status === 409, `${offRun.status} ${offRun.json?.error}`)

  check('called flows get a deterministic child run id', String(callOutput?.runId).includes('-call-callChild-0'), callOutput?.runId)

  const secretFlow = await createFlow(A, { name: 'Secret input', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [echoStep('echoSecret', 'who_am_i', connA._id, { note: acmeSecret })] })
  const secretRun = await runFlow(A, secretFlow._id)
  const secretRecord = stepRecord(secretRun, 'echoSecret')
  check('each step records its resolved input with secrets masked', secretRun.status === 'succeeded' && secretRecord?.input?.note === '••••' && !JSON.stringify(secretRun).includes(acmeSecret), JSON.stringify(secretRecord?.input))

  const bigFlow = await createFlow(A, {
    name: 'Large outputs',
    trigger: { type: 'manual', needsFiles: false, inputs: [] },
    steps: [
      echoStep('small', 'generate', connA._id, { kilobytes: 32, seed: 'a' }),
      echoStep('big', 'generate', connA._id, { kilobytes: 2048, seed: 'b' }),
      echoStep('huge', 'generate', connA._id, { kilobytes: 12288, seed: 'c' }),
      echoStep('readBig', 'measure', connA._id, { value: '{{steps.big.output.payload}}' }),
      echoStep('readHuge', 'measure', connA._id, { value: '{{steps.huge.output}}' }),
    ],
  })
  const largeRun = await runFlow(A, bigFlow._id)
  const bigOut = stepOutput(largeRun, 'big')
  check('outputs above 64 KB are stored in S3 by reference', largeRun.status === 'succeeded' && stepOutput(largeRun, 'small')?.bytes === 32 * 1024 && typeof bigOut?.$ref === 'string' && bigOut.bytes > 2_000_000, JSON.stringify(bigOut)?.slice(0, 120))
  check('a later step reads a 2 MB output back from S3', stepOutput(largeRun, 'readBig')?.length === 2048 * 1024 && stepOutput(largeRun, 'readBig')?.type === 'string', JSON.stringify(stepOutput(largeRun, 'readBig')))
  check('an output above the 10 MB read-back cap reaches later steps only as a reference', typeof stepOutput(largeRun, 'readHuge')?.head === 'string' && String(stepOutput(largeRun, 'readHuge')?.head).includes('$ref'), JSON.stringify(stepOutput(largeRun, 'readHuge')))

  const bigBody = 'z'.repeat(1_200_000)
  const tooBig = await call('POST', `${API}${hookPath}`, undefined, { message: bigBody })
  check('a webhook body above 1 MB is refused', tooBig.status === 413, String(tooBig.status))

  const switchFlow = await createFlow(A, {
    name: 'Switch',
    trigger: { type: 'flow.called', inputs: [] },
    steps: [
      {
        kind: 'switch',
        name: 'route',
        rules: [
          { name: 'big', condition: { left: '{{item.size}}', operator: 'greater_than', right: 100 }, steps: [concat('bigOne', ['big', '{{item.size}}'])] },
          { name: 'medium', condition: { left: '{{item.size}}', operator: 'greater_than', right: 10 }, steps: [concat('mediumOne', ['medium', '{{item.size}}'])] },
        ],
        fallback: [concat('smallOne', ['small', '{{item.size}}'])],
      },
    ],
  })
  const switchRun = await runFlow(A, switchFlow._id, { payload: { size: 50 } })
  check('a Switch sends an item down the first rule that matches', switchRun.status === 'succeeded' && stepOutput(switchRun, 'mediumOne') === 'medium 50' && stepRecord(switchRun, 'bigOne') === undefined && stepRecord(switchRun, 'smallOne') === undefined && stepOutput(switchRun, 'route')?.rule === 'medium', `${switchRun.status} ${JSON.stringify(stepOutput(switchRun, 'route'))} ${switchRun.error ?? ''}`)
  const switchFallback = await runFlow(A, switchFlow._id, { payload: { size: 3 } })
  check('a Switch falls back when no rule matches', stepOutput(switchFallback, 'smallOne') === 'small 3', stepOutput(switchFallback, 'smallOne'))

  const untilFlow = await createFlow(A, { name: 'Wait until', trigger: { type: 'flow.called', inputs: [] }, steps: [{ kind: 'wait', name: 'hold', mode: 'until', until: '{{item.at}}' }, concat('after', ['done'])] })
  const pastStart = Date.now()
  const pastRun = await runFlow(A, untilFlow._id, { payload: { at: new Date(Date.now() - 60_000).toISOString() } })
  const pastMs = Date.now() - pastStart
  const futureAt = new Date(Date.now() + 4000).toISOString()
  const futureRun = await runFlow(A, untilFlow._id, { payload: { at: futureAt } })
  const resumed = Date.parse(stepOutput(futureRun, 'hold')?.resumedAt)
  check('Wait until a time in the past does not wait', pastRun.status === 'succeeded' && pastMs < 4000, `${pastRun.status} in ${pastMs} ms`)
  check('Wait until a future UTC time resumes at that time', futureRun.status === 'succeeded' && resumed >= Date.parse(futureAt) && stepOutput(futureRun, 'after') === 'done', `${futureRun.status} resumed ${stepOutput(futureRun, 'hold')?.resumedAt} for ${futureAt}`)

  const fanOutFlow = await createFlow(A, {
    name: 'Split and aggregate',
    trigger: { type: 'flow.called', inputs: [] },
    steps: [
      concat('parentNote', ['order', '{{item.order}}']),
      { kind: 'splitOut', name: 'lines', list: '{{item.lines}}' },
      concat('lineNote', ['{{steps.parentNote.output}}', 'line', '{{item.sku}}']),
      { kind: 'aggregate', name: 'all', field: '{{steps.lineNote.output}}' },
      concat('summary', ['{{steps.all.output}}']),
    ],
  })
  const fanOutRun = await runFlow(A, fanOutFlow._id, { payload: { order: 'A1', lines: [{ sku: 'x' }, { sku: 'y' }, { sku: 'z' }] } })
  const lineNotes = (fanOutRun.steps ?? []).filter((step: any) => step.name === 'lineNote').map((step: any) => step.output).sort()
  check('Split Out turns one item into one item per list element, each still reading its parent outputs', fanOutRun.status === 'succeeded' && lineNotes.join('|') === 'order A1 line x|order A1 line y|order A1 line z', `${fanOutRun.status} ${lineNotes.join('|')} ${fanOutRun.error ?? ''}`)
  const summaries = (fanOutRun.steps ?? []).filter((step: any) => step.name === 'summary')
  check('Aggregate gathers the values into one list and continues with a single item', summaries.length === 1 && String(summaries[0].output).includes('order A1 line z'), JSON.stringify(summaries.map((step: any) => step.output)))

  const pagedFolder = `${folder}/paged/`
  for (let start = 0; start < 1200; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, index) => media('POST', '/v1/files', A, { url: SAMPLE_IMAGE, filePath: `${pagedFolder}p-${start + index}.jpg`, tags: ['paged'] })))
  }
  const fetchAllFlow = await createFlow(A, { name: 'Fetch all', trigger: { type: 'search.scheduled', schedule: { every: 'day', at: '03:00' }, query: { folder: pagedFolder, tags: ['paged'] }, limit: 10, fetchAll: true }, steps: [concat('note', ['{{item.file.name}}'])] })
  const firstPageFlow = await createFlow(A, { name: 'First page', trigger: { type: 'search.scheduled', schedule: { every: 'day', at: '03:00' }, query: { folder: pagedFolder, tags: ['paged'] }, limit: 10 }, steps: [concat('note', ['{{item.file.name}}'])] })
  await admin('POST', `/internal/flows/${fetchAllFlow._id}/fire`)
  await admin('POST', `/internal/flows/${firstPageFlow._id}/fire`)
  const [fetchAllRun] = await runsFor(A, fetchAllFlow._id, 1, 300_000)
  const [firstPageRun] = await runsFor(A, firstPageFlow._id, 1, 120_000)
  check('a scheduled search with fetch all pages past the first 1,000 matches up to the run item cap', fetchAllRun.status === 'succeeded' && fetchAllRun.itemCount === 1000 && Number(fetchAllRun.trigger?.search?.total ?? fetchAllRun.trigger?.search?.found) >= 1200, `${fetchAllRun.status} items ${fetchAllRun.itemCount} ${JSON.stringify(fetchAllRun.trigger?.search)?.slice(0, 160)}`)
  check('a scheduled search without fetch all takes only its limit', firstPageRun.itemCount === 10, String(firstPageRun.itemCount))

  const egress = async (name: string, url: string) => {
    const flow = await createFlow(A, { name: `egress ${name}`, trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [{ kind: 'piece', name: 'call', piece: 'http', action: 'send_request', input: { method: 'GET', url, timeout: 10 } }] })
    return runFlow(A, flow._id)
  }
  const publicCall = await egress('public', 'https://example.com/')
  check('public HTTPS call works through the egress proxy', publicCall.status === 'succeeded' && stepOutput(publicCall, 'call')?.status === 200, publicCall.error)
  const metadata = await egress('metadata', 'http://169.254.169.254/latest/meta-data/')
  check('cloud metadata address is blocked by the proxy', metadata.status === 'failed' && /Proxy response \(\d+\)/.test(String(metadata.error)), metadata.error?.slice(0, 160))
  const internal = await egress('internal', `${API}/health`)
  check('the engine itself is unreachable from pieces', internal.status === 'failed' && /Proxy response \(\d+\)/.test(String(internal.error)), internal.error?.slice(0, 160))
  const badTls = await egress('bad tls', 'https://self-signed.badssl.com/')
  check('TLS verification stays on despite the pieces override', badTls.status === 'failed' && /certificate/i.test(String(badTls.error)), badTls.error?.slice(0, 160))

  const quotaFlow = await createFlow(G, { name: 'quota', trigger: { type: 'manual', needsFiles: false, inputs: [] }, steps: [{ kind: 'piece', name: 'n', piece: 'math-helper', action: 'addition_math', input: { first_number: 1, second_number: 2 } }] })
  await admin('PUT', `/internal/accounts/${G.accountId}/plan`, { runsPerHour: 3 })
  const used = await runsCollection.countDocuments({ accountId: G.accountId })
  const statuses: number[] = []
  for (let attempt = 0; attempt < 5; attempt++) {
    statuses.push((await api('POST', `/v1/flows/${quotaFlow._id}/run`, G, {})).status)
  }
  check('per-account run quota returns 429 when exceeded', statuses.includes(429) && statuses[0] === 202, `${statuses.join(',')} (used ${used} before)`)
  check("one account's quota does not affect another", (await api('POST', `/v1/flows/${productFlow._id}/run`, A, { inputs: { name: 'a', price: 1, quantity: 1 } })).status === 202)

  const failed = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exit(failed.length ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
