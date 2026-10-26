import { randomBytes } from 'node:crypto'
import { decryptSecret } from '../shared/aws'
import { getCollections } from '../shared/mongo'
import { getTemporalClient } from '../shared/runs'
import { scheduleIdFor } from '../shared/schedules'

const API = process.env.API_URL ?? 'http://localhost:3000'
const MEDIA = process.env.MEDIA_URL ?? 'http://localhost:3100'
const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'local-service-token'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'local-admin-token'
const DASHBOARD = process.env.DASHBOARD_URL ?? 'http://localhost:8080'
const SAMPLE_IMAGE = 'https://ik.imagekit.io/demo/default-image.jpg'

type Result = { name: string; ok: boolean; detail: string }
const results: Result[] = []

function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

type Caller = { accountId: string; token?: string }

async function call(method: string, url: string, who?: Caller, body?: unknown) {
  const headers: Record<string, string> = body !== undefined ? { 'content-type': 'application/json' } : {}
  if (who) {
    headers.authorization = `Bearer ${who.token ?? SERVICE_TOKEN}`
    headers['x-ik-account-id'] = who.accountId
    headers['x-ik-user-id'] = `tester@${who.accountId}.example`
  }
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

async function waitFor<T>(label: string, fn: () => Promise<T | undefined>, timeoutMs = 120000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) {
      return value
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitForRun(who: Caller, runId: string): Promise<any> {
  return waitFor(`run ${runId}`, async () => {
    const run = await api('GET', `/v1/runs/${runId}`, who)
    return run.json?.status === 'succeeded' || run.json?.status === 'failed' ? run.json : undefined
  })
}

async function runsFor(who: Caller, flowId: string, count: number, timeoutMs = 120000): Promise<any[]> {
  return waitFor(`${count} finished runs of ${flowId}`, async () => {
    const list = (await api('GET', `/v1/runs?flowId=${flowId}`, who)).json as any[]
    const done = list.filter((run) => run.status === 'succeeded' || run.status === 'failed')
    if (done.length < count) return undefined
    return Promise.all(done.map(async (run) => (await api('GET', `/v1/runs/${run._id}`, who)).json))
  }, timeoutMs)
}

async function settle(who: Caller, flowId: string, ms = 6000): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, ms))
  return ((await api('GET', `/v1/runs?flowId=${flowId}`, who)).json as any[]).length
}

async function runFlow(who: Caller, flowId: string, body: unknown = {}): Promise<any> {
  const started = await api('POST', `/v1/flows/${flowId}/run`, who, body)
  if (started.status !== 202) {
    throw new Error(`Run did not start: ${started.status} ${JSON.stringify(started.json)}`)
  }
  return waitForRun(who, started.json.runId)
}

const stepOutput = (run: any, name: string) => run?.steps?.find((step: any) => step.name === name)

async function createFlow(who: Caller, body: unknown) {
  const response = await api('POST', '/v1/flows', who, body)
  if (response.status !== 200) {
    throw new Error(`Flow create failed: ${response.status} ${JSON.stringify(response.json)}`)
  }
  return response.json
}

const concat = (name: string, texts: unknown[]) => ({ kind: 'piece', name, piece: 'text-helper', action: 'concat', input: { texts, separator: ' ' } })

async function main() {
  await waitFor('api health', async () => ((await api('GET', '/health').catch(() => ({ status: 0 }))).status === 200 ? true : undefined))
  const suffix = randomBytes(3).toString('hex')
  const A: Caller = { accountId: `acme-${suffix}` }
  const G: Caller = { accountId: `globex-${suffix}` }

  check('request without the service token is rejected', (await api('GET', '/v1/flows')).status === 401)
  check('request with a wrong service token is rejected', (await api('GET', '/v1/flows', { accountId: A.accountId, token: 'wrong' })).status === 401)
  const me = await api('GET', '/v1/me', A)
  check('account is created on first request from the dashboard', me.status === 200 && me.json?.id === A.accountId, JSON.stringify(me.json))
  await api('GET', '/v1/me', G)
  const serviceOnly = await call('PUT', `${API}/internal/accounts/${G.accountId}/plan`, { accountId: G.accountId }, { runsPerHour: 1000, maxSteps: 20 })
  check('the service token cannot change plans', serviceOnly.status === 401)
  const plan = await call('PUT', `${API}/internal/accounts/${G.accountId}/plan`, { accountId: G.accountId, token: ADMIN_TOKEN }, { runsPerHour: 3, maxSteps: 20 })
  check('an administrator can set an account plan', plan.status === 200 && plan.json?.plan?.runsPerHour === 3)
  await call('PUT', `${API}/internal/accounts/${A.accountId}/plan`, { accountId: A.accountId, token: ADMIN_TOKEN }, { runsPerHour: 200, maxSteps: 20 })
  const login = await fetch(`${DASHBOARD}/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'accountId=demo&userId=e2e%40example.com', redirect: 'manual' })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
  const proxied = await fetch(`${DASHBOARD}/dam-flows/api/internal/accounts/demo/plan`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ runsPerHour: 0, maxSteps: 1 }) })
  check('the dashboard proxy refuses administrative routes', Boolean(cookie) && proxied.status === 404, String(proxied.status))

  const acmeSecret = `acme-secret-${suffix}`
  const connA = (await api('POST', '/v1/connections', A, { name: 'echo', piece: 'echo-auth', values: { secret_text: acmeSecret } })).json
  const listed = await api('GET', '/v1/connections', A)
  const duplicateName = await api('POST', '/v1/connections', A, { name: 'echo', piece: 'echo-auth', values: { secret_text: 'another' } })
  check('a second account with the same name is refused clearly', duplicateName.status === 409, String(duplicateName.status))
  const missingField = await api('POST', '/v1/connections', A, { name: 'empty', piece: 'echo-auth', values: {} })
  check('required sign-in fields are checked', missingField.status === 400, JSON.stringify(missingField.json))
  check('connections are never returned with secrets', Boolean(connA?._id) && !JSON.stringify(listed.json).includes(acmeSecret) && !JSON.stringify(listed.json).includes('envelope'))
  const { connections } = await getCollections()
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
    trigger: { type: 'manual', batch: false, inputs: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'price', label: 'Price', type: 'number', required: true }, { key: 'quantity', label: 'Quantity', type: 'number', required: true }] },
    steps: [
      { kind: 'piece', name: 'slug', piece: 'text-helper', action: 'slugify', input: { text: '{{trigger.inputs.name}}' } },
      { kind: 'piece', name: 'total', piece: 'math-helper', action: 'multiplication_math', input: { first_number: '{{trigger.inputs.price}}', second_number: '{{trigger.inputs.quantity}}' } },
      { kind: 'piece', name: 'echo', piece: 'echo-auth', action: 'who_am_i', connectionId: connA._id, input: { note: '{{steps.slug.output}}' } },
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
  check('manual run succeeds through orchestrator and runner', productRun.status === 'succeeded', productRun.error)
  check('step outputs chain through the run context', stepOutput(productRun, 'bigLabel')?.output === 'Big order: Red-Running-Shoe', JSON.stringify(stepOutput(productRun, 'bigLabel')?.output))
  check('run records which dashboard user started it', productRun.startedBy === `tester@${A.accountId}.example`)
  const echo = stepOutput(productRun, 'echo')?.output
  check('connection is decrypted in the runner and masked in the output', echo?.status === 200 && echo?.receivedAuthorization === 'Bearer ••••' && !JSON.stringify(productRun).includes(acmeSecret), JSON.stringify(echo))

  const stolen = await api('POST', '/v1/flows', G, { name: 'steal', steps: [{ kind: 'piece', name: 'echo', piece: 'echo-auth', action: 'who_am_i', connectionId: connA._id, input: {} }] })
  check("account cannot use another account's connection", stolen.status === 400, stolen.json?.error)
  check("account cannot read another account's flow", (await api('GET', `/v1/flows/${productFlow._id}`, G)).status === 404)
  check("account cannot read another account's run", (await api('GET', `/v1/runs/${productRun._id}`, G)).status === 404)
  check("account cannot run another account's flow", (await api('POST', `/v1/flows/${productFlow._id}/run`, G, {})).status === 404)
  const stale = await api('PUT', `/v1/flows/${productFlow._id}`, A, { name: 'Product copy, older tab', expectedVersion: productFlow.version - 1 })
  check('saving over a newer version of a flow is refused', stale.status === 409, String(stale.status))

  const folder = `/e2e-${suffix}`
  const upload = async (who: Caller, name: string, extra: Record<string, unknown> = {}) => (await media('POST', '/v1/files', who, { url: SAMPLE_IMAGE, filePath: `${folder}/${name}`, ...extra })).json

  const uploadFlow = await createFlow(A, {
    name: 'Thumbnail on upload',
    trigger: { type: 'file.uploaded', folder: `${folder}/products/`, fileKinds: ['image'] },
    steps: [{ kind: 'piece', name: 'thumb', piece: 'image-helper', action: 'resize_image', input: { image: '{{trigger.file.url}}', width: 200, height: 200, aspectRatio: true, resultFileName: 'thumb' } }],
  })
  const movedFlow = await createFlow(A, { name: 'Moved', trigger: { type: 'file.moved', folder: `${folder}/archive/` }, steps: [concat('note', ['moved from', '{{trigger.movedFrom}}'])] })
  const tagFlow = await createFlow(A, { name: 'Sale tag', trigger: { type: 'tags.changed', change: 'added', tag: 'sale' }, steps: [concat('note', ['added', '{{trigger.tagsAdded}}'])] })
  const metaFlow = await createFlow(A, { name: 'Approved', trigger: { type: 'metadata.changed', field: 'status', value: 'approved' }, steps: [concat('note', ['status is', '{{trigger.file.customMetadata.status}}'])] })
  const eventFlow = await createFlow(A, { name: 'Video ready', trigger: { type: 'imagekit.event', events: ['video.transformation.ready'] }, steps: [concat('note', ['ready', '{{trigger.data.quality}}'])] })

  const shoe = await upload(A, 'products/shoe.jpg', { tags: ['shoes'], customMetadata: { status: 'review' } })
  await upload(A, 'other/banner.jpg')
  await upload(A, 'products/manual.pdf')
  check('media service stores files and publishes events', Boolean(shoe?.fileId))
  const [uploadRun] = await runsFor(A, uploadFlow._id, 1)
  check('"File uploaded" trigger starts the matching flow', uploadRun.status === 'succeeded' && uploadRun.source === 'file.uploaded', uploadRun.error)
  check('folder and file type filters skip other uploads', (await settle(A, uploadFlow._id, 3000)) === 1)
  const thumbRef = stepOutput(uploadRun, 'thumb')?.output as string
  check('piece file output is stored in S3 under the account prefix', typeof thumbRef === 'string' && thumbRef.includes(`/accounts/${A.accountId}/`), thumbRef)
  const download = await call('GET', `${API}/v1/files?ref=${encodeURIComponent(thumbRef)}`, A)
  check('owner can download the generated file', download.status === 200 && download.bytes > 1000, `${download.bytes} bytes`)
  check('other account cannot download it', (await call('GET', `${API}/v1/files?ref=${encodeURIComponent(thumbRef)}`, G)).status === 404)

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { tags: ['shoes', 'new'] })
  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { tags: ['shoes', 'new', 'sale'] })
  const [tagRun] = await runsFor(A, tagFlow._id, 1)
  check('"Tags changed" fires only when the chosen tag is added', tagRun.status === 'succeeded' && JSON.stringify(stepOutput(tagRun, 'note')?.output).includes('sale') && (await settle(A, tagFlow._id, 3000)) === 1, JSON.stringify(stepOutput(tagRun, 'note')?.output))

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { customMetadata: { status: 'rejected' } })
  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { customMetadata: { status: 'approved' } })
  const [metaRun] = await runsFor(A, metaFlow._id, 1)
  check('"Metadata changed" fires only for the chosen value', stepOutput(metaRun, 'note')?.output === 'status is approved' && (await settle(A, metaFlow._id, 3000)) === 1, stepOutput(metaRun, 'note')?.output)

  await media('PATCH', `/v1/files/${shoe.fileId}`, A, { filePath: `${folder}/archive/shoe.jpg` })
  const [movedRun] = await runsFor(A, movedFlow._id, 1)
  check('"File moved" fires when a file enters the folder', stepOutput(movedRun, 'note')?.output === `moved from ${folder}/products/`, stepOutput(movedRun, 'note')?.output)

  await media('POST', '/v1/events', A, { type: 'video.transformation.accepted', fileId: shoe.fileId, data: { quality: 'hd' } })
  await media('POST', '/v1/events', A, { type: 'video.transformation.ready', fileId: shoe.fileId, data: { quality: 'hd' } })
  const [eventRun] = await runsFor(A, eventFlow._id, 1)
  check('"ImageKit event" fires only for the chosen event types', stepOutput(eventRun, 'note')?.output === 'ready hd' && (await settle(A, eventFlow._id, 3000)) === 1, stepOutput(eventRun, 'note')?.output)

  const perFile = await createFlow(A, { name: 'Per file', trigger: { type: 'manual', batch: false, inputs: [{ key: 'label', label: 'Label', type: 'text', required: false }] }, steps: [concat('note', ['{{trigger.inputs.label}}', '{{trigger.file.name}}'])] })
  const batch = await createFlow(A, { name: 'Batch', trigger: { type: 'manual', batch: true, inputs: [] }, steps: [{ kind: 'loop', name: 'each', items: '{{trigger.files}}', steps: [concat('name', ['{{loop.item.name}}'])] }] })
  const second = await upload(A, 'library/second.jpg')
  const automations = (await api('GET', '/v1/automations', A)).json as any[]
  check('Media Library lists flows that can be run on files', automations.some((automation) => automation.id === perFile._id) && automations.some((automation) => automation.id === batch._id))
  const perFileStart = await api('POST', `/v1/flows/${perFile._id}/run`, A, { fileIds: [shoe.fileId, second.fileId], inputs: { label: 'hero' } })
  check('"Run from the Media Library" starts one run per selected file', perFileStart.status === 202 && perFileStart.json.runIds.length === 2)
  const perFileRuns = await Promise.all(perFileStart.json.runIds.map((id: string) => waitForRun(A, id)))
  check('each run gets its file and the form inputs', perFileRuns.every((run) => String(stepOutput(run, 'note')?.output).startsWith('hero ')))
  const batchRun = await runFlow(A, batch._id, { fileIds: [shoe.fileId, second.fileId] })
  check('batch mode sends all selected files to one run', batchRun.status === 'succeeded' && stepOutput(batchRun, 'each[1].name')?.output === 'second.jpg', batchRun.error)
  const globexManual = await createFlow(G, { name: 'Globex manual', trigger: { type: 'manual', batch: false, inputs: [] }, steps: [concat('note', ['{{trigger.file.name}}'])] })
  const foreignFile = await api('POST', `/v1/flows/${globexManual._id}/run`, G, { fileIds: [shoe.fileId] })
  check("account cannot run a flow on another account's files", foreignFile.status === 400, foreignFile.json?.error)

  const childFlow = await createFlow(A, { name: 'Child', trigger: { type: 'flow.called', inputs: [{ key: 'word', label: 'Word', type: 'text', required: true }] }, steps: [concat('shout', ['{{trigger.input.word}}', '!'])] })
  const parentFlow = await createFlow(A, {
    name: 'Parent',
    trigger: { type: 'manual', batch: false, inputs: [] },
    steps: [{ kind: 'wait', name: 'pause', duration: 3, unit: 'seconds' }, { kind: 'callFlow', name: 'callChild', flowId: childFlow._id, wait: true, input: { word: 'hello' } }],
  })
  const notCallable = await api('POST', '/v1/flows', A, { name: 'bad', steps: [{ kind: 'callFlow', name: 'c', flowId: perFile._id, wait: false, input: {} }] })
  check('only flows with the "Called by another flow" trigger can be called', notCallable.status === 400, notCallable.json?.error)
  const started = Date.now()
  const parentRun = await runFlow(A, parentFlow._id)
  const waited = stepOutput(parentRun, 'pause')?.output
  check('Wait step pauses the run with a Temporal timer', waited?.waited === '3 seconds' && Date.parse(waited.resumedAt) - Date.parse(waited.startedAt) >= 3000 && Date.now() - started >= 3000, JSON.stringify(waited))
  const callOutput = stepOutput(parentRun, 'callChild')?.output
  check('"Run another flow" waits for the result', parentRun.status === 'succeeded' && callOutput?.outputs?.shout === 'hello !', JSON.stringify(callOutput))
  const childRun = (await api('GET', `/v1/runs/${callOutput?.runId}`, A)).json
  check('called flow has its own run linked to the parent', childRun?.source === 'flow.called' && childRun?.parentRunId === parentRun._id)

  const client = await getTemporalClient()
  const scheduleFlow = await createFlow(A, { name: 'Every hour', trigger: { type: 'schedule', schedule: { every: 'hours', interval: 1 }, timezone: 'UTC' }, steps: [concat('tick', ['tick'])] })
  const scheduled = (await api('GET', `/v1/flows/${scheduleFlow._id}`, A)).json
  check('saving a scheduled flow creates a Temporal schedule', Array.isArray(scheduled.nextRuns) && scheduled.nextRuns.length > 0, JSON.stringify(scheduled.nextRuns))
  await client.schedule.getHandle(scheduleIdFor(scheduleFlow._id)).trigger()
  const [tickRun] = await runsFor(A, scheduleFlow._id, 1)
  check('"Schedule" trigger starts a run', tickRun.status === 'succeeded' && tickRun.source === 'schedule')
  await api('PUT', `/v1/flows/${scheduleFlow._id}`, A, { enabled: false })
  const paused = await client.schedule.getHandle(scheduleIdFor(scheduleFlow._id)).describe()
  check('turning a flow off pauses its schedule', paused.state.paused === true)
  await api('DELETE', `/v1/flows/${scheduleFlow._id}`, A)
  const gone = await client.schedule.getHandle(scheduleIdFor(scheduleFlow._id)).describe().then(() => 'exists', () => 'deleted')
  check('deleting a flow deletes its schedule', gone === 'deleted')

  await upload(A, 'drafts/one.jpg', { tags: ['draft'] })
  await upload(A, 'drafts/two.jpg', { tags: ['draft'] })
  await upload(A, 'drafts/final.jpg', { tags: ['final'] })
  const searchFlow = await createFlow(A, {
    name: 'Draft sweep',
    trigger: { type: 'search.scheduled', schedule: { every: 'day', at: '09:00' }, timezone: 'Asia/Kolkata', query: { folder: `${folder}/drafts/`, tags: ['draft'] }, limit: 10 },
    steps: [concat('note', ['draft', '{{trigger.file.name}}'])],
  })
  await client.schedule.getHandle(scheduleIdFor(searchFlow._id)).trigger()
  const searchRuns = await runsFor(A, searchFlow._id, 2)
  const names = searchRuns.map((run) => stepOutput(run, 'note')?.output).sort()
  check('"Scheduled search" runs once per matching file', names.join(',') === 'draft one.jpg,draft two.jpg' && (await settle(A, searchFlow._id, 3000)) === 2, names.join(','))

  const hookFlow = await createFlow(A, { name: 'Webhook', trigger: { type: 'webhook' }, steps: [concat('greeting', ['hook says', '{{trigger.body.message}}'])] })
  check('webhook with a wrong token is rejected', (await call('POST', `${API}/hooks/${hookFlow._id}/wrong-token`, undefined, { message: 'x' })).status === 404)
  const hooked = await call('POST', `${API}${new URL(hookFlow.webhookUrl).pathname}`, undefined, { message: 'hello' })
  const hookRun = hooked.status === 202 ? await waitForRun(A, hooked.json.runId) : undefined
  check('"Webhook" trigger starts a run', stepOutput(hookRun, 'greeting')?.output === 'hook says hello', JSON.stringify(stepOutput(hookRun, 'greeting')))

  const loopFlow = await createFlow(A, { name: 'Loop', trigger: { type: 'manual', batch: false, inputs: [] }, steps: [{ kind: 'loop', name: 'each', items: '{{trigger.inputs.items}}', steps: [concat('up', ['item', '{{loop.item}}'])] }] })
  const loopTest = await createFlow(A, { name: 'Loop test', trigger: { type: 'flow.called', inputs: [] }, steps: [{ kind: 'loop', name: 'each', items: '{{trigger.items}}', steps: [concat('up', ['item', '{{loop.item}}'])] }] })
  const loopRun = await runFlow(A, loopTest._id, { payload: { items: ['a', 'b', 'c'] } })
  check('loop runs its body per item', loopRun.status === 'succeeded' && stepOutput(loopRun, 'each[2].up')?.output === 'item c', loopRun.error)
  const limitRun = await runFlow(A, loopTest._id, { payload: { items: Array.from({ length: 30 }, (_, index) => String(index)) } })
  check('plan step limit stops runaway loops', limitRun.status === 'failed' && String(limitRun.error).includes('Step limit'), limitRun.error)

  const egress = async (name: string, url: string) => {
    const flow = await createFlow(A, { name: `egress ${name}`, trigger: { type: 'manual', batch: false, inputs: [] }, steps: [{ kind: 'piece', name: 'call', piece: 'http', action: 'send_request', input: { method: 'GET', url, timeout: 10 } }] })
    return runFlow(A, flow._id)
  }
  const publicCall = await egress('public', 'https://example.com/')
  check('public HTTPS call works through the egress proxy', publicCall.status === 'succeeded' && stepOutput(publicCall, 'call')?.output?.status === 200, publicCall.error)
  const metadata = await egress('metadata', 'http://169.254.169.254/latest/meta-data/')
  check('cloud metadata address is blocked by the proxy', metadata.status === 'failed' && /Proxy response \(\d+\)/.test(String(metadata.error)), metadata.error?.slice(0, 160))
  const internal = await egress('internal', 'http://api:3000/health')
  check('internal service is unreachable from pieces', internal.status === 'failed' && /Proxy response \(\d+\)/.test(String(internal.error)), internal.error?.slice(0, 160))
  const badTls = await egress('bad tls', 'https://self-signed.badssl.com/')
  check('TLS verification stays on despite the pieces override', badTls.status === 'failed' && /certificate/i.test(String(badTls.error)), badTls.error?.slice(0, 160))

  const quotaFlow = await createFlow(G, { name: 'quota', trigger: { type: 'manual', batch: false, inputs: [] }, steps: [{ kind: 'piece', name: 'n', piece: 'math-helper', action: 'addition_math', input: { first_number: 1, second_number: 2 } }] })
  const statuses: number[] = []
  for (let attempt = 0; attempt < 4; attempt++) {
    statuses.push((await api('POST', `/v1/flows/${quotaFlow._id}/run`, G, {})).status)
  }
  check('per-account run quota returns 429 when exceeded', statuses.join(',') === '202,202,202,429', statuses.join(','))
  check("one account's quota does not affect another", (await api('POST', `/v1/flows/${loopFlow._id}/run`, A, { inputs: {} })).status === 202)

  const failed = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exit(failed.length ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
