import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import Fastify, { FastifyReply, FastifyRequest } from 'fastify'
import { authMethods, isSignIn, oauthRedirectUri } from '../auth'
import { checkFormInputs, formInputsOf, normalizeTrigger, OAUTH_RESULT_MESSAGE, scheduleOf } from '../dsl'
import type { MediaFile, PieceStep, TriggerConfig } from '../dsl'
import { encryptSecret, getFile } from '../shared/aws'
import { config } from '../shared/config'
import { getMediaFile, listMediaFiles, searchMedia, toImageKitSearchQuery } from '../shared/media'
import { AccountDoc, ConnectionDoc, FlowDoc, getCollections, RunDoc } from '../shared/mongo'
import type { PropOptionsInput, PropOptionsResult, RefreshedCredential, RunContext, SignInExchangeInput, TestStepInput } from '../shared/run-types'
import { consumeRunQuota, ensureAccount, getTemporalClient, QuotaExceededError, startRun } from '../shared/runs'
import { nextRunTimes, removeFlowSchedule, syncFlowSchedule } from '../shared/schedules'
import { builderCatalog, findExposedPiece } from './catalog'
import { normalizeLayout, validateSteps, ValidationError } from './validation'

const MAX_FILES_PER_RUN_REQUEST = 100

class ConflictError extends Error {}

const newWebhookToken = () => randomBytes(18).toString('base64url')

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000

declare module 'fastify' {
  interface FastifyRequest {
    account: AccountDoc
    userId?: string
  }
}

const app = Fastify({ logger: { level: 'info' }, bodyLimit: 1024 * 1024 })

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ValidationError) {
    return reply.code(400).send({ error: error.message })
  }
  if (error instanceof QuotaExceededError) {
    return reply.code(429).send({ error: error.message })
  }
  if (error instanceof ConflictError) {
    return reply.code(409).send({ error: error.message })
  }
  app.log.error(error)
  return reply.code((error as { statusCode?: number }).statusCode ?? 500).send({ error: (error as Error).message })
})

function hasToken(request: FastifyRequest, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(request.headers.authorization ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const hasServiceToken = (request: FastifyRequest) => hasToken(request, config.serviceToken())

const header = (request: FastifyRequest, name: string): string | undefined => {
  const value = request.headers[name]
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined
}

async function requireAccount(request: FastifyRequest, reply: FastifyReply) {
  const accountId = header(request, 'x-ik-account-id')
  if (!hasServiceToken(request) || !accountId || !/^[A-Za-z0-9_-]{1,64}$/.test(accountId)) {
    return reply.code(401).send({ error: 'Requests must come from the dashboard with a service token and x-ik-account-id' })
  }
  request.account = await ensureAccount(accountId, header(request, 'x-ik-account-name'))
  request.userId = header(request, 'x-ik-user-id')
}

const publicConnection = ({ envelope: _envelope, ...rest }: ConnectionDoc) => rest

const publicFlow = (flow: FlowDoc) => ({
  ...flow,
  webhookUrl: flow.trigger.type === 'webhook' ? `${config.publicApiUrl()}/hooks/${flow._id}/${flow.trigger.token}` : undefined,
})

app.get('/health', async () => ({ ok: true }))

app.put<{ Params: { id: string } }>('/internal/accounts/:id/plan', async (request, reply) => {
  if (!hasToken(request, config.adminToken())) {
    return reply.code(401).send({ error: 'Invalid admin token' })
  }
  const body = (request.body ?? {}) as { name?: string; runsPerHour?: number; maxSteps?: number }
  const runsPerHour = Number(body.runsPerHour)
  const maxSteps = Number(body.maxSteps)
  if (!Number.isInteger(runsPerHour) || runsPerHour < 0 || !Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new ValidationError('runsPerHour and maxSteps must be whole numbers')
  }
  await ensureAccount(request.params.id, body.name)
  const { accounts } = await getCollections()
  await accounts.updateOne({ _id: request.params.id }, { $set: { plan: { runsPerHour, maxSteps } } })
  return accounts.findOne({ _id: request.params.id })
})

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)

function oauthResultPage(ok: boolean, message: string): string {
  const payload = JSON.stringify({ type: OAUTH_RESULT_MESSAGE, ok, message }).replace(/</g, '\\u003c')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${ok ? 'Connected' : 'Could not connect'}</title>
<style>body{font-family:Poppins,system-ui,sans-serif;color:#3b485e;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}div{max-width:420px;text-align:center}</style></head>
<body><div><h2>${ok ? 'Connected' : 'Could not connect'}</h2><p>${escapeHtml(message)}</p><p>You can close this window.</p></div>
<script>try{window.opener&&window.opener.postMessage(${payload},'*')}catch(e){}setTimeout(function(){window.close()},${ok ? 1200 : 6000})</script></body></html>`
}

app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>('/oauth/callback', async (request, reply) => {
  reply.type('text/html')
  const { oauthStates, connections } = await getCollections()
  const state = request.query.state ? await oauthStates.findOneAndDelete({ _id: request.query.state }) : null
  if (!state) return reply.code(400).send(oauthResultPage(false, 'This sign-in link has expired. Start again from Connected accounts.'))
  if (request.query.error || !request.query.code) {
    return reply.code(400).send(oauthResultPage(false, request.query.error_description ?? request.query.error ?? 'The service did not return a sign-in code.'))
  }
  const piece = findExposedPiece(state.piece)
  const signIn = piece ? authMethods.signIn(piece.auth) : undefined
  if (!piece || !signIn || signIn.method.id !== state.method) return reply.code(400).send(oauthResultPage(false, 'This service is no longer available for sign-in.'))
  const connectionId = randomUUID()
  try {
    const exchange: SignInExchangeInput = {
      accountId: state.accountId,
      connectionId,
      piece: piece.name,
      props: state.props,
      code: request.query.code,
      redirectUri: oauthRedirectUri(),
      codeVerifier: state.codeVerifier,
    }
    const client = await getTemporalClient()
    const credential = await client.workflow.execute<(input: SignInExchangeInput) => Promise<RefreshedCredential>>('signInExchange', {
      taskQueue: config.flowsTaskQueue(),
      workflowId: `sign-in-${connectionId}`,
      args: [exchange],
      workflowExecutionTimeout: '1 minute',
    })
    await connections.insertOne({
      _id: connectionId,
      accountId: state.accountId,
      name: state.name,
      piece: piece.name,
      authType: signIn.definition.type,
      method: signIn.method.id,
      version: 1,
      status: 'active',
      refreshAfter: credential.refreshAfter,
      envelope: credential.envelope,
      createdBy: state.userId,
      createdAt: new Date(),
    })
    return reply.send(oauthResultPage(true, `"${state.name}" is connected to ${piece.displayName}.`))
  } catch (error) {
    const message = isDuplicateKey(error) ? `An account named "${state.name}" already exists. Pick another name.` : ((error as { cause?: Error }).cause?.message ?? (error as Error).message)
    return reply.code(400).send(oauthResultPage(false, message))
  }
})

app.post<{ Params: { flowId: string; token: string } }>('/hooks/:flowId/:token', async (request, reply) => {
  const { flows } = await getCollections()
  const flow = await flows.findOne({ _id: request.params.flowId, enabled: true })
  if (!flow || flow.trigger.type !== 'webhook' || flow.trigger.token !== request.params.token) {
    return reply.code(404).send({ error: 'Not found' })
  }
  const account = await ensureAccount(flow.accountId)
  const run = await startRun(account, flow, { body: request.body ?? null, receivedAt: new Date().toISOString() }, 'webhook')
  return reply.code(202).send({ runId: run._id })
})

const checkInputs = (trigger: TriggerConfig, inputs: Record<string, unknown>) => {
  const fields = formInputsOf(trigger)
  return fields ? checkFormInputs(fields, inputs) : inputs
}

app.register(async (scoped) => {
  scoped.addHook('preHandler', requireAccount)

  scoped.get('/v1/me', async (request) => {
    const { account } = request
    return { id: account._id, name: account.name, plan: account.plan, userId: request.userId }
  })

  scoped.get('/v1/pieces', async () => builderCatalog())

  scoped.post<{ Params: { piece: string; action: string } }>('/v1/pieces/:piece/actions/:action/options', async (request) => {
    const body = (request.body ?? {}) as { prop?: string; connectionId?: string; input?: Record<string, unknown> }
    const piece = findExposedPiece(request.params.piece)
    const action = piece?.actions.find((candidate) => candidate.name === request.params.action)
    const prop = body.prop ? action?.props[body.prop] : undefined
    if (!piece || !action || !prop || !['DROPDOWN', 'MULTI_SELECT_DROPDOWN'].includes(prop.type)) {
      throw new ValidationError('That setting does not have a list of choices')
    }
    if (body.connectionId) {
      const { connections } = await getCollections()
      const connection = await connections.findOne({ _id: body.connectionId, accountId: request.account._id })
      if (!connection || connection.piece !== piece.name) throw new ValidationError('Account not found for this service')
    }
    const input: PropOptionsInput = {
      accountId: request.account._id,
      piece: piece.name,
      action: action.name,
      prop: body.prop!,
      input: body.input && typeof body.input === 'object' ? body.input : {},
      connectionId: body.connectionId,
    }
    const client = await getTemporalClient()
    return client.workflow.execute<(input: PropOptionsInput) => Promise<PropOptionsResult>>('propOptions', {
      taskQueue: config.flowsTaskQueue(),
      workflowId: `${request.account._id}-options-${randomUUID()}`,
      args: [input],
      workflowExecutionTimeout: '45 seconds',
    })
  })

  scoped.get('/v1/media/files', async (request) => listMediaFiles(request.account._id))

  scoped.post('/v1/media/search', async (request) => {
    const body = (request.body ?? {}) as { query?: unknown; limit?: number }
    const trigger = normalizeTrigger({ type: 'search.scheduled', schedule: { every: 'day', at: '00:00' }, query: body.query, limit: body.limit ?? 50 })
    if (trigger.type !== 'search.scheduled') throw new ValidationError('Invalid search')
    const result = await searchMedia(request.account._id, trigger.query, trigger.limit)
    return { total: result.total, files: result.files.slice(0, 10), searchQuery: toImageKitSearchQuery(trigger.query) }
  })

  scoped.post('/v1/oauth/start', async (request) => {
    const body = (request.body ?? {}) as { piece?: string; name?: string; props?: Record<string, unknown> }
    const piece = body.piece ? findExposedPiece(body.piece) : undefined
    const signIn = piece ? authMethods.signIn(piece.auth) : undefined
    if (!piece || !signIn) throw new ValidationError('This service does not offer sign-in')
    const availability = signIn.method.availability(signIn.definition, piece.name)
    if (!availability.available) throw new ValidationError(availability.reason)
    const name = body.name?.trim()
    if (!name) throw new ValidationError('Name the account first')
    const { connections, oauthStates } = await getCollections()
    if (await connections.findOne({ accountId: request.account._id, name })) throw new ConflictError(`An account named "${name}" already exists. Pick another name.`)
    const fields = signIn.method.fields(signIn.definition)
    const props = Object.fromEntries(Object.entries(body.props ?? {}).filter(([key]) => key in fields).map(([key, value]) => [key, String(value ?? '').trim()]))
    const state = randomBytes(24).toString('base64url')
    const started = signIn.method.startSignIn(signIn.definition, piece.name, props, oauthRedirectUri(), state)
    await oauthStates.insertOne({ _id: state, accountId: request.account._id, userId: request.userId, piece: piece.name, method: signIn.method.id, name, props, codeVerifier: started.codeVerifier, createdAt: new Date() })
    return { authorizeUrl: started.authorizeUrl }
  })

  scoped.get('/v1/connections', async (request) => {
    const { connections } = await getCollections()
    return (await connections.find({ accountId: request.account._id }).sort({ createdAt: -1 }).toArray()).map(publicConnection)
  })

  scoped.post('/v1/connections', async (request) => {
    const body = (request.body ?? {}) as { name?: string; piece?: string; method?: string; values?: Record<string, unknown> }
    const piece = body.piece ? findExposedPiece(body.piece) : undefined
    const name = body.name?.trim()
    if (!name || !piece) {
      throw new ValidationError('Choose a service and name the account')
    }
    const forms = authMethods.supported(piece.auth).filter(({ method }) => !isSignIn(method))
    const chosen = body.method ? forms.find(({ method }) => method.id === body.method) : forms[0]
    if (!chosen) {
      throw new ValidationError(`${piece.displayName} cannot be connected this way. Use its sign-in button.`)
    }
    const credential = chosen.method.connect(chosen.definition, body.values && typeof body.values === 'object' ? body.values : {})
    const connectionId = randomUUID()
    const envelope = await encryptSecret(credential.value, { accountId: request.account._id, connectionId })
    const doc: ConnectionDoc = {
      _id: connectionId,
      accountId: request.account._id,
      name,
      piece: piece.name,
      authType: chosen.definition.type,
      method: chosen.method.id,
      version: 1,
      status: 'active',
      refreshAfter: credential.refreshAfter,
      envelope,
      createdBy: request.userId,
      createdAt: new Date(),
    }
    const { connections } = await getCollections()
    try {
      await connections.insertOne(doc)
    } catch (error) {
      if (isDuplicateKey(error)) throw new ConflictError(`An account named "${name}" already exists. Pick another name.`)
      throw error
    }
    return publicConnection(doc)
  })

  scoped.delete<{ Params: { id: string } }>('/v1/connections/:id', async (request, reply) => {
    const { connections } = await getCollections()
    const result = await connections.deleteOne({ _id: request.params.id, accountId: request.account._id })
    return result.deletedCount ? { deleted: true } : reply.code(404).send({ error: 'Not found' })
  })

  scoped.get('/v1/flows', async (request) => {
    const { flows } = await getCollections()
    return (await flows.find({ accountId: request.account._id }).sort({ updatedAt: -1 }).toArray()).map(publicFlow)
  })

  scoped.get('/v1/automations', async (request) => {
    const { flows } = await getCollections()
    const manual = await flows.find({ accountId: request.account._id, enabled: true, 'trigger.type': 'manual' }).sort({ name: 1 }).toArray()
    return manual.map((flow) => ({ id: flow._id, name: flow.name, trigger: flow.trigger }))
  })

  scoped.get<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
    const { flows } = await getCollections()
    const flow = await flows.findOne({ _id: request.params.id, accountId: request.account._id })
    if (!flow) {
      return reply.code(404).send({ error: 'Not found' })
    }
    return { ...publicFlow(flow), nextRuns: scheduleOf(flow.trigger) && flow.enabled ? await nextRunTimes(flow._id) : undefined }
  })

  scoped.post('/v1/flows', async (request) => {
    const body = (request.body ?? {}) as { name?: string; enabled?: boolean; trigger?: unknown; steps?: unknown; layout?: unknown }
    if (!body.name) {
      throw new ValidationError('name is required')
    }
    const collections = await getCollections()
    const now = new Date()
    const flowId = randomUUID()
    const flow: FlowDoc = {
      _id: flowId,
      accountId: request.account._id,
      name: body.name,
      enabled: body.enabled ?? true,
      version: 1,
      trigger: normalizeTrigger(body.trigger, undefined, newWebhookToken),
      layout: normalizeLayout(body.layout),
      steps: await validateSteps(body.steps ?? [], request.account._id, collections, flowId),
      createdBy: request.userId,
      updatedBy: request.userId,
      createdAt: now,
      updatedAt: now,
    }
    await collections.flows.insertOne(flow)
    await syncFlowSchedule(flow)
    return publicFlow(flow)
  })

  scoped.put<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
    const body = (request.body ?? {}) as { name?: string; enabled?: boolean; trigger?: unknown; steps?: unknown; layout?: unknown; expectedVersion?: number }
    const collections = await getCollections()
    const existing = await collections.flows.findOne({ _id: request.params.id, accountId: request.account._id })
    if (!existing) {
      return reply.code(404).send({ error: 'Not found' })
    }
    if (body.expectedVersion !== undefined && body.expectedVersion !== existing.version) {
      throw new ConflictError(`Someone else saved this flow (version ${existing.version}) after you opened it. Reload to see their changes.`)
    }
    const updated: FlowDoc = {
      ...existing,
      name: body.name ?? existing.name,
      enabled: body.enabled ?? existing.enabled,
      trigger: body.trigger ? normalizeTrigger(body.trigger, existing.trigger, newWebhookToken) : existing.trigger,
      steps: body.steps ? await validateSteps(body.steps, request.account._id, collections, existing._id) : existing.steps,
      layout: body.layout !== undefined ? normalizeLayout(body.layout) : existing.layout,
      version: existing.version + 1,
      updatedBy: request.userId,
      updatedAt: new Date(),
    }
    const replaced = await collections.flows.replaceOne({ _id: existing._id, accountId: request.account._id, version: existing.version }, updated)
    if (replaced.matchedCount === 0) {
      throw new ConflictError('Someone else saved this flow at the same moment. Reload to see their changes.')
    }
    await syncFlowSchedule(updated)
    return publicFlow(updated)
  })

  scoped.delete<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
    const { flows } = await getCollections()
    const result = await flows.deleteOne({ _id: request.params.id, accountId: request.account._id })
    if (!result.deletedCount) {
      return reply.code(404).send({ error: 'Not found' })
    }
    await removeFlowSchedule(request.params.id)
    return { deleted: true }
  })

  scoped.post('/v1/test-step', async (request) => {
    const body = (request.body ?? {}) as { flowId?: string; step?: PieceStep; context?: RunContext }
    if (!body.step || body.step.kind !== 'piece') {
      throw new ValidationError('step must be a piece step')
    }
    const collections = await getCollections()
    await validateSteps([body.step], request.account._id, collections)
    const context = body.context && typeof body.context === 'object' ? body.context : { trigger: {}, steps: {} }
    if (JSON.stringify(context).length > 512 * 1024) {
      throw new ValidationError('Test data is too large')
    }
    await consumeRunQuota(request.account)
    const runId = `${request.account._id}-test-${randomUUID()}`
    const input: TestStepInput = { accountId: request.account._id, flowId: body.flowId ?? 'draft', runId, step: body.step, context: { trigger: context.trigger ?? {}, steps: context.steps ?? {}, loop: context.loop } }
    const client = await getTemporalClient()
    return client.workflow.execute('testStep', {
      taskQueue: config.flowsTaskQueue(),
      workflowId: runId,
      args: [input],
      workflowExecutionTimeout: '2 minutes',
    })
  })

  scoped.post<{ Params: { id: string } }>('/v1/flows/:id/run', async (request, reply) => {
    const { flows } = await getCollections()
    const flow = await flows.findOne({ _id: request.params.id, accountId: request.account._id })
    if (!flow) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const body = (request.body ?? {}) as { fileIds?: unknown; inputs?: Record<string, unknown>; payload?: unknown }
    const options = { startedBy: request.userId }
    if (flow.trigger.type !== 'manual') {
      const run = await startRun(request.account, flow, body.payload ?? {}, flow.trigger.type, options)
      return reply.code(202).send({ runIds: [run._id], runId: run._id })
    }
    const inputs = checkInputs(flow.trigger, body.inputs && typeof body.inputs === 'object' ? body.inputs : {})
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : []
    if (fileIds.length > MAX_FILES_PER_RUN_REQUEST) {
      throw new ValidationError(`Run on at most ${MAX_FILES_PER_RUN_REQUEST} files at a time`)
    }
    const files: MediaFile[] = []
    for (const fileId of fileIds) {
      const file = await getMediaFile(request.account._id, fileId)
      if (!file) throw new ValidationError(`File ${fileId} was not found in this account`)
      files.push(file)
    }
    const runBy = request.userId
    const payloads = files.length === 0 ? [{ inputs, runBy }] : flow.trigger.batch ? [{ files, inputs, runBy }] : files.map((file) => ({ file, inputs, runBy }))
    const runs: RunDoc[] = []
    for (const payload of payloads) {
      runs.push(await startRun(request.account, flow, payload, 'manual', options))
    }
    return reply.code(202).send({ runIds: runs.map((run) => run._id), runId: runs[0]?._id })
  })

  scoped.get<{ Querystring: { flowId?: string; limit?: string } }>('/v1/runs', async (request) => {
    const { runs } = await getCollections()
    const filter = { accountId: request.account._id, ...(request.query.flowId ? { flowId: request.query.flowId } : {}) }
    return runs
      .find(filter, { projection: { steps: 0, trigger: 0 } })
      .sort({ createdAt: -1 })
      .limit(Math.min(Number(request.query.limit ?? 50), 200))
      .toArray()
  })

  scoped.get<{ Params: { id: string } }>('/v1/runs/:id', async (request, reply) => {
    const { runs } = await getCollections()
    const run = await runs.findOne({ _id: request.params.id, accountId: request.account._id })
    return run ?? reply.code(404).send({ error: 'Not found' })
  })

  scoped.get<{ Querystring: { ref?: string } }>('/v1/files', async (request, reply) => {
    const prefix = `s3://${config.filesBucket()}/`
    const ref = request.query.ref ?? ''
    const key = ref.startsWith(prefix) ? ref.slice(prefix.length) : ''
    if (!key.startsWith(`accounts/${request.account._id}/`) || key.includes('..')) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const file = await getFile(key)
    return reply.header('content-type', file.contentType ?? 'application/octet-stream').send(file.body)
  })
})

async function main() {
  await getCollections()
  void getTemporalClient()
  await app.listen({ host: '0.0.0.0', port: config.port('3000') })
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
