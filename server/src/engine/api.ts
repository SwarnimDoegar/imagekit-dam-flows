import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authMethods, isSignIn, oauthRedirectUri } from '../auth'
import { checkFormInputs, formInputsOf, normalizeTrigger, OAUTH_RESULT_MESSAGE, scheduleOf, walkSteps } from '../dsl'
import type { MediaFile, PieceStep, Step, TriggerConfig } from '../dsl'
import { encryptSecret, getFile } from '../shared/aws'
import { config, PLAN_WEIGHTS, type Plan, type PlanTier } from '../shared/config'
import { getMediaFile, listMediaFiles, searchMedia, toImageKitSearchQuery } from '../shared/media'
import { AccountDoc, ConnectionDoc, FlowDoc, flowVersionId, getCollections, RUN_CLOSED, type RerunMode, type RunDoc } from '../shared/mongo'
import { PRIORITY_CUSTOMER, type ItemContext, type PropOptionsInput, type PropOptionsResult, type RunItem, type SignInExchangeInput, type TestStepInput } from '../shared/run-types'
import { clearFlowsActive, consumeRunQuota, eagerStart, ensureAccount, getTemporalClient, manualRunId, QuotaExceededError, webhookRunId } from '../shared/runs'
import { checkScheduleFloor, nextRunTimes, removeFlowSchedule, syncFlowSchedule } from '../shared/schedules'
import { builderCatalog, findExposedPiece } from '../api/catalog'
import { normalizeLayout, validateSteps, ValidationError } from '../api/validation'
import { admit, snapshotOf, snapshotOfVersion, triggerContext } from './admission'
import { forgetAccount } from './consumer'
import { verifyWebhookSignature } from './webhook-signature'
import { exchangeSignInCode } from '../runner/activities'
import { allQueues, queueFor, queueName } from './queues'

class ConflictError extends Error {}

const newWebhookToken = () => randomBytes(18).toString('base64url')

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000

declare module 'fastify' {
  interface FastifyRequest {
    account: AccountDoc
    userId?: string
    rawBody?: Buffer
  }
}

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

const publicTrigger = (trigger: TriggerConfig) => (trigger.type === 'webhook' ? { ...trigger, secret: undefined } : trigger)

const webhookUrlOf = (flowId: string, trigger: TriggerConfig) => (trigger.type === 'webhook' ? `${config.publicApiUrl()}/hooks/${flowId}/${trigger.token}` : undefined)

const publicFlow = (flow: FlowDoc, revealSecret = false) => {
  return {
    ...flow,
    trigger: publicTrigger(flow.trigger),
    webhookUrl: webhookUrlOf(flow._id, flow.trigger),
    webhookSecret: revealSecret && flow.trigger.type === 'webhook' && flow.trigger.signing?.enabled ? flow.trigger.secret : undefined,
  }
}

const publicRun = (run: RunDoc) => run

async function runItemsOf(runId: string, limit?: number): Promise<RunItem[]> {
  const { runItems } = await getCollections()
  const cursor = runItems.find({ runId }, { projection: { _id: 0, json: 1 } }).sort({ index: 1 })
  if (limit) cursor.limit(limit)
  return (await cursor.toArray()).map((item) => ({ json: item.json }))
}

function stepNamesBefore(steps: Step[], index: number): string[] {
  const names: string[] = []
  walkSteps(steps.slice(0, index), (step) => names.push(step.name))
  return names
}

const REDACTED_HOOK = /^(\/hooks\/[^/]+\/)[^/?]+/

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)

function oauthResultPage(ok: boolean, message: string): string {
  const payload = JSON.stringify({ type: OAUTH_RESULT_MESSAGE, ok, message }).replace(/</g, '\\u003c')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${ok ? 'Connected' : 'Could not connect'}</title>
<style>body{font-family:Poppins,system-ui,sans-serif;color:#3b485e;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}div{max-width:420px;text-align:center}</style></head>
<body><div><h2>${ok ? 'Connected' : 'Could not connect'}</h2><p>${escapeHtml(message)}</p><p>You can close this window.</p></div>
<script>try{window.opener&&window.opener.postMessage(${payload},'*')}catch(e){}setTimeout(function(){window.close()},${ok ? 1200 : 6000})</script></body></html>`
}

const checkInputs = (trigger: TriggerConfig, inputs: Record<string, unknown>) => {
  const fields = formInputsOf(trigger)
  return fields ? checkFormInputs(fields, inputs) : inputs
}

async function publishVersion(flow: FlowDoc): Promise<void> {
  const { flowVersions } = await getCollections()
  await flowVersions.updateOne(
    { _id: flowVersionId(flow._id, flow.version) },
    { $setOnInsert: { accountId: flow.accountId, flowId: flow._id, version: flow.version, name: flow.name, trigger: flow.trigger, steps: flow.steps, publishedBy: flow.updatedBy, createdAt: new Date() } },
    { upsert: true },
  )
}

async function afterFlowChange(flow: FlowDoc): Promise<void> {
  await syncFlowSchedule(flow)
  await clearFlowsActive(flow.accountId)
  forgetAccount(flow.accountId)
}

function topLevelStepName(stoppedAt: string | undefined): string | undefined {
  if (!stoppedAt) return undefined
  return stoppedAt.split(/[[.]/)[0]
}

export function buildApi(): FastifyInstance {
  const app = Fastify({
    logger: {
      level: 'info',
      serializers: {
        req: (request: { method: string; url: string }) => ({ method: request.method, url: request.url.replace(REDACTED_HOOK, '$1[token]') }),
      },
    },
    bodyLimit: 1024 * 1024,
  })

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = body as Buffer
    request.rawBody = raw
    if (raw.length === 0) return done(null, {})
    try {
      done(null, JSON.parse(raw.toString('utf8')))
    } catch {
      const error = new Error('The request body is not valid JSON') as Error & { statusCode: number }
      error.statusCode = 400
      done(error, undefined)
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ValidationError) return reply.code(400).send({ error: error.message })
    if (error instanceof QuotaExceededError) return reply.code(429).send({ error: error.message })
    if (error instanceof ConflictError) return reply.code(409).send({ error: error.message })
    app.log.error(error)
    return reply.code((error as { statusCode?: number }).statusCode ?? 500).send({ error: (error as Error).message })
  })

  app.get('/health', async () => ({ ok: true, queues: allQueues().map((queue) => queue.name), shards: config.shards() }))

  app.put<{ Params: { id: string } }>('/internal/accounts/:id/plan', async (request, reply) => {
    if (!hasToken(request, config.adminToken())) return reply.code(401).send({ error: 'Invalid admin token' })
    const body = (request.body ?? {}) as { name?: string; tier?: string; weight?: number; runsPerHour?: number; activeTimeMs?: number }
    const current = (await ensureAccount(request.params.id, body.name)).plan
    const tier = (body.tier ?? current.tier) as PlanTier
    if (!(tier in PLAN_WEIGHTS)) throw new ValidationError(`tier must be one of ${Object.keys(PLAN_WEIGHTS).join(', ')}`)
    const plan: Plan = {
      tier,
      weight: body.weight !== undefined ? Number(body.weight) : body.tier ? PLAN_WEIGHTS[tier] : current.weight,
      runsPerHour: body.runsPerHour !== undefined ? Number(body.runsPerHour) : current.runsPerHour,
      activeTimeMs: body.activeTimeMs !== undefined ? Number(body.activeTimeMs) : current.activeTimeMs,
    }
    if (!Number.isInteger(plan.weight) || plan.weight < 1 || !Number.isInteger(plan.runsPerHour) || plan.runsPerHour < 0 || !Number.isInteger(plan.activeTimeMs) || plan.activeTimeMs < 1000) {
      throw new ValidationError('weight (>= 1), runsPerHour (>= 0) and activeTimeMs (>= 1000) must be whole numbers')
    }
    const { accounts } = await getCollections()
    await accounts.updateOne({ _id: request.params.id }, { $set: { plan } })
    forgetAccount(request.params.id)
    return accounts.findOne({ _id: request.params.id })
  })

  app.post<{ Params: { id: string } }>('/internal/flows/:id/fire', async (request, reply) => {
    if (!hasToken(request, config.adminToken())) return reply.code(401).send({ error: 'Invalid admin token' })
    const { schedules } = await getCollections()
    const result = await schedules.updateOne({ _id: request.params.id }, { $set: { nextFireAt: new Date() }, $unset: { leaseUntil: '' } })
    return result.matchedCount ? { fired: true } : reply.code(404).send({ error: 'No schedule for that flow' })
  })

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
      const credential = await exchangeSignInCode(exchange)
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
    const flow = await flows.findOne({ _id: request.params.flowId, enabled: true, state: 'enabled' })
    if (!flow || flow.trigger.type !== 'webhook' || flow.trigger.token !== request.params.token) {
      return reply.code(404).send({ error: 'Not found' })
    }
    if (flow.trigger.signing?.enabled) {
      if (!flow.trigger.secret) return reply.code(401).send({ error: 'This webhook requires a signature but has no secret yet; save the flow again' })
      const verdict = verifyWebhookSignature(request.rawBody ?? Buffer.alloc(0), request.headers, flow.trigger.secret, Date.now())
      if (!verdict.ok) return reply.code(401).send({ error: verdict.reason })
    }
    const account = await ensureAccount(flow.accountId)
    const deliveryId = header(request, 'x-delivery-id') ?? randomUUID()
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string' && (name.startsWith('x-') || name === 'content-type' || name === 'user-agent') && name !== 'x-delivery-id') headers[name] = value.slice(0, 500)
    }
    const receivedAt = new Date().toISOString()
    const result = await admit({
      account,
      flow: await snapshotOf(flow),
      source: 'webhook',
      trigger: triggerContext('webhook', { headers }),
      items: [{ json: { body: request.body ?? null, receivedAt, deliveryId } }],
      runId: webhookRunId(account._id, flow._id, deliveryId),
    })
    return reply.code(202).send({ runId: result.run._id, outcome: result.outcome })
  })

  app.register(async (scoped) => {
    scoped.addHook('preHandler', requireAccount)

    scoped.get('/v1/me', async (request) => {
      const { account } = request
      return { id: account._id, name: account.name, plan: account.plan, userId: request.userId, queues: { event: queueFor('event', account._id), ondemand: queueFor('ondemand', account._id), background: queueFor('background', account._id) } }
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
        taskQueue: queueFor('ondemand', request.account._id),
        workflowId: `${request.account._id}-options-${randomUUID()}`,
        args: [input],
        workflowExecutionTimeout: '45 seconds',
        priority: { priorityKey: PRIORITY_CUSTOMER, fairnessKey: request.account._id, fairnessWeight: request.account.plan.weight },
        ...eagerStart(),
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
      if (!name || !piece) throw new ValidationError('Choose a service and name the account')
      const forms = authMethods.supported(piece.auth).filter(({ method }) => !isSignIn(method))
      const chosen = body.method ? forms.find(({ method }) => method.id === body.method) : forms[0]
      if (!chosen) throw new ValidationError(`${piece.displayName} cannot be connected this way. Use its sign-in button.`)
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
      return (await flows.find({ accountId: request.account._id }).sort({ updatedAt: -1 }).toArray()).map((flow) => publicFlow(flow))
    })

    scoped.get('/v1/automations', async (request) => {
      const { flows } = await getCollections()
      const manual = await flows.find({ accountId: request.account._id, enabled: true, state: 'enabled', 'trigger.type': 'manual' }).sort({ name: 1 }).toArray()
      return manual.map((flow) => ({ id: flow._id, name: flow.name, trigger: flow.trigger }))
    })

    scoped.get<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
      const { flows } = await getCollections()
      const flow = await flows.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!flow) return reply.code(404).send({ error: 'Not found' })
      return { ...publicFlow(flow), nextRuns: scheduleOf(flow.trigger) && flow.enabled && flow.state === 'enabled' ? await nextRunTimes(flow) : undefined }
    })

    scoped.get<{ Params: { id: string; version: string } }>('/v1/flows/:id/versions/:version', async (request, reply) => {
      const snapshot = /^[1-9]\d{0,8}$/.test(request.params.version) ? await snapshotOfVersion(request.account._id, request.params.id, Number(request.params.version)) : undefined
      if (!snapshot) return reply.code(404).send({ error: 'Not found' })
      return { flowId: snapshot.flowId, name: snapshot.name, version: snapshot.version, trigger: publicTrigger(snapshot.trigger), steps: snapshot.steps, webhookUrl: webhookUrlOf(snapshot.flowId, snapshot.trigger) }
    })

    scoped.post('/v1/flows', async (request) => {
      const body = (request.body ?? {}) as { name?: string; enabled?: boolean; trigger?: unknown; steps?: unknown; layout?: unknown }
      if (!body.name) throw new ValidationError('name is required')
      const collections = await getCollections()
      const now = new Date()
      const flowId = randomUUID()
      const enabled = body.enabled ?? true
      const trigger = normalizeTrigger(body.trigger, undefined, newWebhookToken)
      const schedule = scheduleOf(trigger)
      if (schedule) checkScheduleFloor(schedule.spec)
      const flow: FlowDoc = {
        _id: flowId,
        accountId: request.account._id,
        name: body.name,
        enabled,
        state: enabled ? 'enabled' : 'disabled',
        stateChangedAt: now,
        version: 1,
        trigger,
        layout: normalizeLayout(body.layout),
        steps: await validateSteps(body.steps ?? [], request.account._id, collections, flowId),
        createdBy: request.userId,
        updatedBy: request.userId,
        createdAt: now,
        updatedAt: now,
      }
      await collections.flows.insertOne(flow)
      await publishVersion(flow)
      await afterFlowChange(flow)
      return publicFlow(flow, true)
    })

    scoped.put<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
      const body = (request.body ?? {}) as { name?: string; enabled?: boolean; trigger?: unknown; steps?: unknown; layout?: unknown; expectedVersion?: number }
      const collections = await getCollections()
      const existing = await collections.flows.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!existing) return reply.code(404).send({ error: 'Not found' })
      if (body.expectedVersion !== undefined && body.expectedVersion !== existing.version) {
        throw new ConflictError(`Someone else saved this flow (version ${existing.version}) after you opened it. Reload to see their changes.`)
      }
      const enabled = body.enabled ?? existing.enabled
      const trigger = body.trigger ? normalizeTrigger(body.trigger, existing.trigger, newWebhookToken) : existing.trigger
      const schedule = scheduleOf(trigger)
      if (schedule) checkScheduleFloor(schedule.spec)
      const contentChanged = body.trigger !== undefined || body.steps !== undefined || (body.name !== undefined && body.name !== existing.name)
      const now = new Date()
      const stateChanged = enabled !== existing.enabled || existing.state === 'archived'
      const updated: FlowDoc = {
        ...existing,
        name: body.name ?? existing.name,
        enabled,
        state: enabled ? 'enabled' : 'disabled',
        stateChangedAt: stateChanged ? now : existing.stateChangedAt,
        trigger,
        steps: body.steps ? await validateSteps(body.steps, request.account._id, collections, existing._id) : existing.steps,
        layout: body.layout !== undefined ? normalizeLayout(body.layout) : existing.layout,
        version: contentChanged ? existing.version + 1 : existing.version,
        updatedBy: request.userId,
        updatedAt: now,
      }
      const replaced = await collections.flows.replaceOne({ _id: existing._id, accountId: request.account._id, version: existing.version }, updated)
      if (replaced.matchedCount === 0) throw new ConflictError('Someone else saved this flow at the same moment. Reload to see their changes.')
      if (contentChanged) await publishVersion(updated)
      await afterFlowChange(updated)
      const newSecret = updated.trigger.type === 'webhook' && updated.trigger.secret && (existing.trigger.type !== 'webhook' || existing.trigger.secret !== updated.trigger.secret)
      return publicFlow(updated, Boolean(newSecret))
    })

    scoped.delete<{ Params: { id: string } }>('/v1/flows/:id', async (request, reply) => {
      const { flows, flowVersions } = await getCollections()
      const result = await flows.deleteOne({ _id: request.params.id, accountId: request.account._id })
      if (!result.deletedCount) return reply.code(404).send({ error: 'Not found' })
      await flowVersions.deleteMany({ flowId: request.params.id, accountId: request.account._id })
      await removeFlowSchedule(request.params.id)
      await clearFlowsActive(request.account._id)
      forgetAccount(request.account._id)
      return { deleted: true }
    })

    scoped.post('/v1/test-step', async (request) => {
      const body = (request.body ?? {}) as { flowId?: string; step?: PieceStep; context?: Partial<ItemContext> }
      if (!body.step || body.step.kind !== 'piece') throw new ValidationError('step must be a piece step')
      const collections = await getCollections()
      await validateSteps([body.step], request.account._id, collections)
      const context = body.context && typeof body.context === 'object' ? body.context : {}
      if (JSON.stringify(context).length > 512 * 1024) throw new ValidationError('Test data is too large')
      await consumeRunQuota(request.account)
      const runId = `${request.account._id}-test-${randomUUID()}`
      const input: TestStepInput = {
        accountId: request.account._id,
        flowId: body.flowId ?? 'draft',
        runId,
        step: body.step,
        context: { trigger: (context.trigger as ItemContext['trigger']) ?? triggerContext('manual', { user: request.userId }), item: context.item ?? {}, steps: context.steps ?? {}, loop: context.loop },
      }
      const client = await getTemporalClient()
      return client.workflow.execute('testStep', {
        taskQueue: queueFor('ondemand', request.account._id),
        workflowId: runId,
        args: [input],
        workflowExecutionTimeout: '2 minutes',
        priority: { priorityKey: PRIORITY_CUSTOMER, fairnessKey: request.account._id, fairnessWeight: request.account.plan.weight },
        ...eagerStart(),
      })
    })

    scoped.post<{ Params: { id: string } }>('/v1/flows/:id/run', async (request, reply) => {
      const { flows } = await getCollections()
      const flow = await flows.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!flow) return reply.code(404).send({ error: 'Not found' })
      const body = (request.body ?? {}) as { fileIds?: unknown; inputs?: Record<string, unknown>; payload?: unknown; requestId?: string }
      if (!flow.enabled || flow.state !== 'enabled') throw new ConflictError(`Flow "${flow.name}" is turned off; turn it on to run it`)
      const snapshot = await snapshotOf(flow)
      const requestId = typeof body.requestId === 'string' && body.requestId ? body.requestId.slice(0, 100) : randomUUID()
      const runId = manualRunId(request.account._id, flow._id, requestId)
      if (flow.trigger.type !== 'manual') {
        const result = await admit({
          account: request.account,
          flow: snapshot,
          source: flow.trigger.type,
          trigger: triggerContext(flow.trigger.type, { user: request.userId, payload: body.payload ?? {} }),
          items: [{ json: body.payload ?? {} }],
          runId,
          startedBy: request.userId,
          family: 'ondemand',
        })
        return reply.code(202).send({ runIds: [result.run._id], runId: result.run._id, outcome: result.outcome })
      }
      const inputs = checkInputs(flow.trigger, body.inputs && typeof body.inputs === 'object' ? body.inputs : {})
      const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : []
      if (fileIds.length > config.maxItemsPerRun()) throw new ValidationError(`Run on at most ${config.maxItemsPerRun()} files at a time`)
      if (fileIds.length === 0 && flow.trigger.needsFiles) throw new ValidationError('This flow needs selected files')
      const files: MediaFile[] = []
      for (const fileId of fileIds) {
        const file = await getMediaFile(request.account._id, fileId)
        if (!file) throw new ValidationError(`File ${fileId} was not found in this account`)
        files.push(file)
      }
      const items = files.length ? files.map((file) => ({ json: { file, inputs } })) : [{ json: { inputs } }]
      const result = await admit({
        account: request.account,
        flow: snapshot,
        source: 'manual',
        trigger: triggerContext('manual', { user: request.userId, inputs }),
        items,
        runId,
        startedBy: request.userId,
        family: 'ondemand',
      })
      return reply.code(202).send({ runIds: [result.run._id], runId: result.run._id, outcome: result.outcome, itemCount: items.length })
    })

    scoped.post<{ Params: { id: string } }>('/v1/flows/:id/cancel-runs', async (request, reply) => {
      const { flows, runs } = await getCollections()
      const flow = await flows.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!flow) return reply.code(404).send({ error: 'Not found' })
      const active = await runs.find({ accountId: request.account._id, flowId: flow._id, status: { $in: ['queued', 'running'] } }, { projection: { _id: 1 } }).toArray()
      const client = await getTemporalClient()
      let cancelled = 0
      for (const run of active) {
        await runs.updateOne({ _id: run._id, status: { $in: ['queued', 'running'] } }, { $set: { status: 'cancelling' } })
        try {
          await client.workflow.getHandle(run._id).cancel()
          cancelled += 1
        } catch (error) {
          app.log.warn(`cancel ${run._id}: ${(error as Error).message}`)
        }
      }
      return { cancelled }
    })

    scoped.get<{ Querystring: { flowId?: string; limit?: string } }>('/v1/runs', async (request) => {
      const { runs } = await getCollections()
      const filter = { accountId: request.account._id, ...(request.query.flowId ? { flowId: request.query.flowId } : {}) }
      return runs
        .find(filter, { projection: { items: 0, trigger: 0 } })
        .sort({ createdAt: -1 })
        .limit(Math.min(Number(request.query.limit ?? 50), 200))
        .toArray()
    })

    scoped.get<{ Params: { id: string } }>('/v1/runs/:id', async (request, reply) => {
      const { runs, runSteps } = await getCollections()
      const run = await runs.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!run) return reply.code(404).send({ error: 'Not found' })
      const steps = await runSteps.find({ accountId: request.account._id, runId: run._id }, { projection: { _id: 0, runId: 0, accountId: 0, expiresAt: 0 } }).sort({ itemIndex: 1, finishedAt: 1 }).toArray()
      return { ...publicRun(run), steps, items: await runItemsOf(run._id, 50) }
    })

    scoped.post<{ Params: { id: string } }>('/v1/runs/:id/cancel', async (request, reply) => {
      const { runs } = await getCollections()
      const run = await runs.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!run) return reply.code(404).send({ error: 'Not found' })
      if (RUN_CLOSED.includes(run.status)) throw new ConflictError(`The run already ${run.status}`)
      const marked = await runs.updateOne({ _id: run._id, status: { $in: ['queued', 'running'] } }, { $set: { status: 'cancelling' } })
      if (marked.matchedCount === 0 && run.status !== 'cancelling') {
        const current = await runs.findOne({ _id: run._id }, { projection: { status: 1 } })
        throw new ConflictError(`The run already ${current?.status ?? 'finished'}`)
      }
      const client = await getTemporalClient()
      try {
        await client.workflow.getHandle(run._id).cancel()
      } catch (error) {
        const current = await runs.findOne({ _id: run._id }, { projection: { status: 1 } })
        if (current && current.status === 'cancelling') {
          const description = await client.workflow.getHandle(run._id).describe().catch(() => undefined)
          const closedAs = description?.status.name
          if (!description || (closedAs && closedAs !== 'RUNNING')) {
            await runs.updateOne({ _id: run._id, status: 'cancelling' }, { $set: { status: closedAs === 'COMPLETED' ? 'succeeded' : 'cancelled', finishedAt: new Date() }, $unset: { current: '' } })
          }
        }
        throw new ConflictError(`The run could not be cancelled: ${(error as Error).message}`)
      }
      return { cancelling: true }
    })

    scoped.post<{ Params: { id: string } }>('/v1/runs/:id/rerun', async (request, reply) => {
      const body = (request.body ?? {}) as { from?: RerunMode }
      const mode: RerunMode = body.from === 'failed' ? 'failed' : 'start'
      const { runs } = await getCollections()
      const original = await runs.findOne({ _id: request.params.id, accountId: request.account._id })
      if (!original) return reply.code(404).send({ error: 'Not found' })
      if (!RUN_CLOSED.includes(original.status)) throw new ConflictError('Wait for the run to finish before rerunning it')
      if (original.status === 'skipped') throw new ConflictError('A skipped run cannot be rerun')
      const snapshot = await snapshotOfVersion(request.account._id, original.flowId, original.flowVersion)
      if (!snapshot) throw new ValidationError('The flow version of this run no longer exists')
      if (!snapshot.enabled) throw new ConflictError('The flow is turned off; turn it on to rerun its runs')
      let resume: { nextStepIndex: number; activeMs: number; sourceRunId: string; copySteps: string[] } | undefined
      if (mode === 'failed') {
        if (original.status !== 'failed' && original.status !== 'cancelled') throw new ConflictError('Only a failed or cancelled run can be rerun from its failed step')
        const failedName = topLevelStepName(original.stoppedAt)
        const index = original.stoppedAtIndex ?? snapshot.steps.findIndex((step) => step.name === failedName)
        if (index < 0 || index >= snapshot.steps.length) throw new ValidationError('The failed step could not be found; rerun from the start instead')
        resume = { nextStepIndex: index, activeMs: 0, sourceRunId: original._id, copySteps: stepNamesBefore(snapshot.steps, index) }
      }
      const result = await admit({
        account: request.account,
        flow: snapshot,
        source: original.source,
        trigger: original.trigger,
        items: await runItemsOf(original._id),
        startedBy: request.userId,
        parentRunId: original.parentRunId,
        depth: original.depth,
        queue: original.queue,
        rerunOf: original._id,
        rerunMode: mode,
        resume,
      })
      return reply.code(202).send({ runId: result.run._id, outcome: result.outcome })
    })

    scoped.get<{ Querystring: { ref?: string } }>('/v1/files', async (request, reply) => {
      const prefix = `s3://${config.filesBucket()}/`
      const ref = request.query.ref ?? ''
      const key = ref.startsWith(prefix) ? ref.slice(prefix.length) : ''
      if (!key.startsWith(`accounts/${request.account._id}/`) || key.includes('..')) return reply.code(404).send({ error: 'Not found' })
      const file = await getFile(key)
      return reply.header('content-type', file.contentType ?? 'application/octet-stream').send(file.body)
    })
  })

  return app
}

export const engineQueueNames = () => ({ eventShard0: queueName('event', 0) })
