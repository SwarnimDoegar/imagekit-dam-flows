import { activityInfo, ApplicationFailure, Context, heartbeat } from '@temporalio/activity'
import { authMethods, isRefreshable, SignInError, type PieceAuthValue } from '../auth'
import { compareValues, resolveTemplates } from '../dsl'
import { decryptSecret, encryptSecret } from '../shared/aws'
import { isRunnable } from '../shared/catalog'
import type {
  BatchItemResult,
  ConnectionForRun,
  EvaluateConditionsInput,
  EvaluateSwitchInput,
  ResolveUntilInput,
  SplitOutInput,
  AggregateInput,
  ItemContext,
  PropOptionsInput,
  PropOptionsResult,
  RefreshedCredential,
  ResolveListsInput,
  ResolveValuesInput,
  RunPieceBatchInput,
  RunPieceBatchResult,
  SignInExchangeInput,
  StepRecordInput,
  TestStepInput,
} from '../shared/run-types'
import { takeTokens } from '../shared/rate-limit'
import { config } from '../shared/config'
import { getRedis, liveStep, type LiveStep } from '../shared/runs'
import { buildPieceContext, finalizeOutput, hydrateOutputs, maskText, normalizeProps, redact, secretStrings } from './ap-context'
import { buildContexts, LIST_SUFFIX, referencedSteps, writeRecords } from './contexts'
import { getCollections, runItemId } from '../shared/mongo'
import { flowMarker } from './flow-marker'
import { failedResponse, headerRecord, objectPairs, observeHttp, type HttpObservation } from './http-observer'
import { authTypes, getAction, getPiece } from './piece-registry'

const CERTIFICATE_ERROR = /self[- ]signed certificate|certificate has expired|unable to verify the first certificate|CERT_|ERR_TLS_CERT/i

const MAX_OPTIONS = 1000

const IDEMPOTENT_ATTEMPTS = 3

export type Unlocked = { auth: PieceAuthValue; secrets: string[] }

function describeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error)
  let cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  while (cause instanceof Error) {
    message = `${message}: ${cause.message}`
    cause = (cause as Error & { cause?: unknown }).cause
  }
  return message
}

function failure(error: unknown, secrets: string[]): Error {
  const message = maskText(describeError(error), secrets)
  if (error instanceof SignInError && error.permanent) return ApplicationFailure.nonRetryable(message, 'SignInRejected')
  if (CERTIFICATE_ERROR.test(message)) return ApplicationFailure.nonRetryable(message, 'CertificateError')
  if (error instanceof ApplicationFailure && error.nonRetryable) return ApplicationFailure.nonRetryable(message, error.type ?? undefined)
  return new Error(message)
}

type HttpShape = { status?: number; statusCode?: number; response?: { status?: number; headers?: Record<string, unknown> }; headers?: Record<string, unknown>; retryAfter?: number; code?: string }

function httpStatusOf(error: unknown, observed?: HttpObservation): number | undefined {
  const failed = failedResponse(observed)
  if (failed) return failed.status
  const shape = error as HttpShape | undefined
  const status = shape?.response?.status ?? shape?.status ?? shape?.statusCode
  return typeof status === 'number' ? status : undefined
}

function httpHeadersOf(error: unknown, observed: HttpObservation | undefined, secrets: string[]): Record<string, string> | undefined {
  const shape = error as HttpShape | undefined
  const headers = failedResponse(observed)?.headers ?? headerRecord(objectPairs(shape?.response?.headers ?? shape?.headers))
  const entries = Object.entries(headers)
  return entries.length ? Object.fromEntries(entries.map(([name, value]) => [name, maskText(value, secrets)])) : undefined
}

function statusOf(error: unknown, observed?: HttpObservation): number | undefined {
  const status = httpStatusOf(error, observed)
  if (status !== undefined) return status
  const match = describeError(error).match(/\b(4\d\d|5\d\d)\b/)
  return match ? Number(match[1]) : undefined
}

function retryAfterMs(error: unknown, observed?: HttpObservation): number | undefined {
  const shape = error as HttpShape | undefined
  if (typeof shape?.retryAfter === 'number') return shape.retryAfter * 1000
  const headers = shape?.response?.headers ?? shape?.headers
  const header = headers?.['retry-after'] ?? headers?.['Retry-After'] ?? failedResponse(observed)?.headers?.['retry-after']
  if (header === undefined || header === null) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(String(header))
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

const isRateLimited = (error: unknown, observed?: HttpObservation) => statusOf(error, observed) === 429 || /too many requests/i.test(describeError(error))

function isTransient(error: unknown, observed?: HttpObservation): boolean {
  if (error instanceof ApplicationFailure && error.nonRetryable) return false
  const status = statusOf(error, observed)
  if (status !== undefined) return status >= 500
  const code = (error as HttpShape)?.code
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|UND_ERR|fetch failed|socket hang up/i.test(`${code ?? ''} ${describeError(error)}`)
}

const encryptionContext = (accountId: string, connectionId: string) => ({ accountId, connectionId })

export async function unlockConnection(accountId: string, connection: ConnectionForRun, pieceName: string): Promise<Unlocked> {
  if (connection.piece !== pieceName) {
    throw ApplicationFailure.nonRetryable(`This account is for ${connection.piece}, not ${pieceName}`, 'WrongConnection')
  }
  const stored = await decryptSecret(connection.envelope, encryptionContext(accountId, connection.connectionId))
  let secrets = secretStrings(stored)
  try {
    const { method, definition } = authMethods.forConnection(authTypes(getPiece(pieceName)), connection, stored)
    const publicFields = method.publicFields(definition)
    secrets = secretStrings(stored, publicFields)
    const auth = await method.unlock(definition, stored, { accountId, connectionId: connection.connectionId, version: connection.version })
    return { auth, secrets: Array.from(new Set([...secrets, ...secretStrings(auth, publicFields)])).sort((left, right) => right.length - left.length) }
  } catch (error) {
    throw failure(error, secrets)
  }
}

type ExecuteParams = {
  accountId: string
  flowId: string
  runId: string
  depth?: number
  invocation: string
  step: RunPieceBatchInput['step']
  context: ItemContext
  unlocked?: Unlocked
  live?: LiveStep
}

type Performed = { output: unknown; input: unknown }

async function performAction({ accountId, flowId, runId, depth, invocation, step, context, unlocked, live }: ExecuteParams, seen?: { input?: unknown }): Promise<Performed> {
  const secrets = unlocked?.secrets ?? []
  const action = getAction(step.piece, step.action)
  const hydrated = await hydrateOutputs(accountId, context)
  const resolvedInput = resolveTemplates(step.input, hydrated) as Record<string, unknown>
  const input = await finalizeOutput(accountId, runId, `${invocation}.input`, resolvedInput, secrets)
  if (seen) seen.input = input
  const propsValue = await normalizeProps(action.props, resolvedInput, accountId)
  const ctx = buildPieceContext({ accountId, flowId, runId, stepName: step.name, invocation, auth: unlocked?.auth, propsValue })
  const onPoll = live ? (polling: boolean) => (polling ? live.pause('polling') : live.resume()) : undefined
  const output = await flowMarker.run({ flowId, runId, depth: depth ?? 0, onPoll }, () => action.run(ctx))
  return { output: await finalizeOutput(accountId, runId, invocation, output, secrets), input }
}

export async function executePieceAction(params: ExecuteParams): Promise<unknown> {
  try {
    return (await performAction(params)).output
  } catch (error) {
    throw failure(error, params.unlocked?.secrets ?? [])
  }
}

export async function runPieceAction(input: TestStepInput & { connection?: ConnectionForRun }): Promise<unknown> {
  if (!isRunnable(input.step.piece, input.step.action)) {
    throw ApplicationFailure.nonRetryable(`"${input.step.piece}.${input.step.action}" is not available in DAM Flows`, 'ActionNotAvailable')
  }
  const unlocked = input.connection ? await unlockConnection(input.accountId, input.connection, input.step.piece) : undefined
  const params: ExecuteParams = { accountId: input.accountId, flowId: input.flowId, runId: input.runId, invocation: input.step.name, step: input.step, context: input.context, unlocked }
  const tokens = await waitForTokens(params)
  if (!tokens.ok) throw ApplicationFailure.retryable(tokens.message, 'OutboundRateLimit')
  return executePieceAction(params)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type ItemOutcome = (
  | { ok: true; output: unknown; input: unknown; attempts: number }
  | { ok: false; error: string; input?: unknown; attempts: number; httpStatus?: number; httpHeaders?: Record<string, string>; rateLimited?: { retryAfterMs?: number; local?: boolean }; nonRetryable?: boolean }
) & { waitedMs?: number }

type Bucket = { key: string; ratePerSecond: number; burst: number }

function bucketsFor(piece: string, connectionId: string | undefined): Bucket[] {
  const limits = config.buckets()
  const buckets: Bucket[] = [{ key: `damflows:bucket:piece:${piece}`, ratePerSecond: limits.pieceRps, burst: limits.pieceRps }]
  if (connectionId) buckets.push({ key: `damflows:bucket:connection:${connectionId}`, ratePerSecond: limits.connectionRps, burst: limits.connectionRps })
  if (piece === 'imagekit') buckets.push({ key: 'damflows:bucket:imagekit', ratePerSecond: limits.imagekitRps, burst: limits.imagekitRps })
  return buckets
}

async function waitForTokens(params: ExecuteParams): Promise<{ ok: true; waitedMs: number } | { ok: false; retryAfterMs: number; message: string }> {
  const live = params.live
  let paused = false
  const onWait = live
    ? async (waitMs: number) => {
        paused = true
        await live.pause('rate-limit', Date.now() + waitMs)
      }
    : undefined
  try {
    const { waitedMs } = await takeTokens(getRedis(), bucketsFor(params.step.piece, params.step.connectionId), config.buckets().inlineWaitMs, onWait)
    return { ok: true, waitedMs }
  } catch (error) {
    if (!/^Outbound rate limit wait exceeded/.test((error as Error).message)) throw error
    return { ok: false, retryAfterMs: Math.max(1000, config.buckets().inlineWaitMs), message: 'Outbound rate limit reached; the call waits for capacity' }
  } finally {
    if (paused) await live?.resume()
  }
}

async function runOneItem(params: ExecuteParams, idempotent: boolean): Promise<ItemOutcome> {
  const secrets = params.unlocked?.secrets ?? []
  let attempts = 0
  const tokens = await waitForTokens(params)
  if (!tokens.ok) return { ok: false, error: tokens.message, attempts: 0, rateLimited: { retryAfterMs: tokens.retryAfterMs, local: true }, waitedMs: config.buckets().inlineWaitMs }
  let waitedMs = tokens.waitedMs
  for (;;) {
    attempts += 1
    const seen: { input?: unknown } = {}
    const observed: HttpObservation = {}
    try {
      const performed = await observeHttp(observed, () => performAction(params, seen))
      return { ok: true, output: performed.output, input: performed.input, attempts, waitedMs }
    } catch (error) {
      const message = maskText(describeError(error), secrets)
      const httpStatus = httpStatusOf(error, observed)
      const httpHeaders = httpHeadersOf(error, observed, secrets)
      if (isRateLimited(error, observed)) return { ok: false, error: message, input: seen.input, attempts, httpStatus, httpHeaders, rateLimited: { retryAfterMs: retryAfterMs(error, observed) }, waitedMs }
      if (idempotent && attempts < IDEMPOTENT_ATTEMPTS && isTransient(error, observed)) {
        await sleep(1000 * attempts)
        waitedMs += 1000 * attempts
        continue
      }
      return { ok: false, error: message, input: seen.input, attempts, httpStatus, httpHeaders, nonRetryable: !isTransient(error, observed), waitedMs }
    }
  }
}

export async function runPieceBatch(input: RunPieceBatchInput): Promise<RunPieceBatchResult> {
  const started = Date.now()
  let waited = 0
  const generation = input.attempt * 100 + activityInfo().attempt
  const results: BatchItemResult[] = []
  const records: StepRecordInput[] = []
  const failAll = (message: string) => {
    for (const index of input.items) {
      results.push({ index, ok: false, error: message })
      records.push({ name: input.name, itemIndex: index, status: 'failed', error: message, attempts: input.attempt })
    }
  }
  if (!isRunnable(input.step.piece, input.step.action)) {
    failAll(`"${input.step.piece}.${input.step.action}" is not available in DAM Flows`)
    await writeRecords(input.accountId, input.runId, records, generation)
    return { results, elapsedMs: Date.now() - started }
  }
  let unlocked: Unlocked | undefined
  try {
    unlocked = input.connection ? await unlockConnection(input.accountId, input.connection, input.step.piece) : undefined
  } catch (error) {
    failAll(describeError(error))
    await writeRecords(input.accountId, input.runId, records, generation)
    return { results, elapsedMs: Date.now() - started }
  }
  const contexts = await buildContexts(input, referencedSteps(input.step.input))
  const live = input.live ? liveStep(input.runId, input.name, `batch:${activityInfo().activityId}`) : undefined
  await live?.start()
  try {
    for (const index of input.items) {
      if (Context.current().cancellationSignal.aborted) {
        results.push({ index, ok: false, error: 'The run was cancelled before this item ran', cancelled: true })
        continue
      }
      const context = contexts.get(index)
      if (!context) {
        results.push({ index, ok: false, error: `Item ${index} does not exist in this run` })
        records.push({ name: input.name, itemIndex: index, status: 'failed', error: `Item ${index} does not exist in this run` })
        continue
      }
      const outcome = await runOneItem({ accountId: input.accountId, flowId: input.flowId, runId: input.runId, depth: input.depth, invocation: `${input.name}.${index}`, step: input.step, context, unlocked, live }, input.meta.idempotent)
      waited += outcome.waitedMs ?? 0
      const attempts = outcome.attempts + (input.attempt - 1)
      if (outcome.ok) {
        results.push({ index, ok: true })
        records.push({ name: input.name, itemIndex: index, status: 'succeeded', input: outcome.input, output: outcome.output, attempts })
      } else if (outcome.rateLimited) {
        results.push({ index, ok: false, error: outcome.error, httpStatus: outcome.httpStatus, httpHeaders: outcome.httpHeaders, rateLimited: outcome.rateLimited })
      } else {
        results.push({ index, ok: false, error: outcome.error, httpStatus: outcome.httpStatus, httpHeaders: outcome.httpHeaders })
        records.push({ name: input.name, itemIndex: index, status: 'failed', input: outcome.input, error: outcome.error, httpStatus: outcome.httpStatus, httpHeaders: outcome.httpHeaders, attempts })
      }
      heartbeat(index)
    }
    await writeRecords(input.accountId, input.runId, records, generation)
  } finally {
    await live?.end()
  }
  return { results, elapsedMs: Math.max(0, Date.now() - started - waited) }
}

export async function evaluateConditions(input: EvaluateConditionsInput): Promise<boolean[]> {
  const contexts = await buildContexts(input, referencedSteps(input.condition))
  const matches: boolean[] = []
  const records: StepRecordInput[] = []
  for (const index of input.items) {
    const context = contexts.get(index)
    let matched = false
    try {
      matched = Boolean(context && compareValues(input.condition.operator, resolveTemplates(input.condition.left, context), resolveTemplates(input.condition.right, context)))
    } catch (error) {
      throw ApplicationFailure.nonRetryable(`Condition could not be evaluated: ${describeError(error)}`, 'BadCondition')
    }
    matches.push(matched)
    records.push({ name: input.name, itemIndex: index, status: 'succeeded', output: { branch: matched ? 'then' : 'else' } })
  }
  await writeRecords(input.accountId, input.runId, records, activityInfo().attempt)
  return matches
}

export async function evaluateSwitch(input: EvaluateSwitchInput): Promise<string[]> {
  const contexts = await buildContexts(input, referencedSteps(input.rules))
  const routes: string[] = []
  const records: StepRecordInput[] = []
  for (const index of input.items) {
    const context = contexts.get(index)
    if (!context) throw ApplicationFailure.nonRetryable(`Item ${index} does not exist in this run`, 'MissingItem')
    let rule = 'fallback'
    try {
      for (const candidate of input.rules) {
        const condition = candidate.condition
        if (compareValues(condition.operator, resolveTemplates(condition.left, context), resolveTemplates(condition.right, context))) {
          rule = candidate.name
          break
        }
      }
    } catch (error) {
      throw ApplicationFailure.nonRetryable(`Switch condition could not be evaluated: ${describeError(error)}`, 'BadCondition')
    }
    routes.push(rule)
    records.push({ name: input.name, itemIndex: index, status: 'succeeded', output: { rule } })
  }
  await writeRecords(input.accountId, input.runId, records, activityInfo().attempt)
  return routes
}

export async function resolveUntil(input: ResolveUntilInput): Promise<{ index: number; until: string }[]> {
  const contexts = await buildContexts(input, referencedSteps(input.until))
  return input.items.map((index) => {
    const context = contexts.get(index)
    if (!context) throw ApplicationFailure.nonRetryable(`Item ${index} does not exist in this run`, 'MissingItem')
    const value = resolveTemplates(input.until, context)
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
      throw ApplicationFailure.nonRetryable(`Wait until must resolve to an ISO UTC timestamp for item ${index}`, 'BadWaitTime')
    }
    return { index, until: new Date(value).toISOString() }
  })
}

export async function splitOut(input: SplitOutInput): Promise<{ indexes: number[]; nextIndex: number }> {
  const contexts = await buildContexts(input, referencedSteps(input.list))
  const children: { index: number; parentIndex: number; json: unknown }[] = []
  const records: StepRecordInput[] = []
  for (const index of input.items) {
    const context = contexts.get(index)
    if (!context) throw ApplicationFailure.nonRetryable(`Item ${index} does not exist in this run`, 'MissingItem')
    const value = resolveTemplates(input.list, context)
    if (!Array.isArray(value)) throw ApplicationFailure.nonRetryable(`Split Out list did not resolve to an array for item ${index}`, 'NotAList')
    if (input.startIndex + children.length + value.length > input.maxItems) throw ApplicationFailure.nonRetryable(`Split Out would exceed the run limit of ${input.maxItems} items`, 'ItemLimit')
    const indexes: number[] = []
    for (const json of value) {
      const childIndex = input.startIndex + children.length
      children.push({ index: childIndex, parentIndex: index, json })
      indexes.push(childIndex)
    }
    records.push({ name: input.name, itemIndex: index, status: 'succeeded', output: { count: indexes.length, indexes } })
  }
  const { runItems, runs } = await getCollections()
  const run = await runs.findOne({ _id: input.runId, accountId: input.accountId }, { projection: { expiresAt: 1 } })
  if (!run) throw ApplicationFailure.nonRetryable(`Run ${input.runId} does not exist`, 'MissingRun')
  if (children.length) await runItems.bulkWrite(children.map((child) => ({ replaceOne: { filter: { _id: runItemId(input.runId, child.index) }, replacement: { _id: runItemId(input.runId, child.index), runId: input.runId, accountId: input.accountId, ...child, expiresAt: run.expiresAt }, upsert: true } })))
  await writeRecords(input.accountId, input.runId, records, activityInfo().attempt)
  return { indexes: children.map((child) => child.index), nextIndex: input.startIndex + children.length }
}

export async function aggregateItems(input: AggregateInput): Promise<void> {
  const contexts = await buildContexts(input, referencedSteps(input.field))
  const values = input.items.map((index) => {
    const context = contexts.get(index)
    if (!context) throw ApplicationFailure.nonRetryable(`Item ${index} does not exist in this run`, 'MissingItem')
    return resolveTemplates(input.field, context)
  })
  const output = await finalizeOutput(input.accountId, input.runId, `${input.name}.aggregate`, values, [])
  await writeRecords(input.accountId, input.runId, input.items.map((itemIndex) => ({ name: input.name, itemIndex, status: 'succeeded', output })), activityInfo().attempt)
}

export async function resolveLists(input: ResolveListsInput): Promise<{ lengths: number[] }> {
  const contexts = await buildContexts(input, referencedSteps(input.expression))
  const lengths: number[] = []
  const records: StepRecordInput[] = []
  for (const index of input.items) {
    const context = contexts.get(index)
    const value = context ? resolveTemplates(input.expression, context) : undefined
    if (!Array.isArray(value)) {
      throw ApplicationFailure.nonRetryable(`Loop items "${input.expression}" did not resolve to a list for item ${index}`, 'NotAList')
    }
    lengths.push(value.length)
    const output = await finalizeOutput(input.accountId, input.runId, `${input.name}${LIST_SUFFIX}.${index}`, { items: value }, [])
    records.push({ name: `${input.name}${LIST_SUFFIX}`, itemIndex: index, status: 'succeeded', output })
  }
  await writeRecords(input.accountId, input.runId, records, activityInfo().attempt)
  return { lengths }
}

export async function resolveValues(input: ResolveValuesInput): Promise<unknown[]> {
  const contexts = await buildContexts(input, referencedSteps(input.value))
  return input.items.map((index) => {
    const context = contexts.get(index)
    return context ? resolveTemplates(input.value, context) : undefined
  })
}

export async function refreshCredential({ accountId, connection }: { accountId: string; connection: ConnectionForRun }): Promise<RefreshedCredential> {
  const stored = await decryptSecret(connection.envelope, encryptionContext(accountId, connection.connectionId))
  const secrets = secretStrings(stored)
  try {
    const { method, definition } = authMethods.forConnection(authTypes(getPiece(connection.piece)), connection, stored)
    if (!isRefreshable(method)) throw new SignInError('This account does not need refreshing', true)
    const refreshed = await method.refresh(definition, stored, connection.piece)
    return { envelope: await encryptSecret(refreshed.value, encryptionContext(accountId, connection.connectionId)), refreshAfter: refreshed.refreshAfter }
  } catch (error) {
    throw failure(error, secrets)
  }
}

export async function exchangeSignInCode(input: SignInExchangeInput): Promise<RefreshedCredential> {
  const signIn = authMethods.signIn(authTypes(getPiece(input.piece)))
  if (!signIn) throw ApplicationFailure.nonRetryable(`${input.piece} does not support signing in`, 'SignInRejected')
  try {
    const result = await signIn.method.completeSignIn(signIn.definition, input.piece, input.props, input.code, input.redirectUri, input.codeVerifier)
    return { envelope: await encryptSecret(result.value, encryptionContext(input.accountId, input.connectionId)), refreshAfter: result.refreshAfter }
  } catch (error) {
    throw failure(error, [input.code, ...(input.codeVerifier ? [input.codeVerifier] : [])])
  }
}

type OptionsLoader = (value: Record<string, unknown>, ctx: unknown) => Promise<{ options?: { label: unknown; value: unknown }[]; disabled?: boolean; placeholder?: string }>

export async function loadPropOptions({ input, connection }: { input: PropOptionsInput; connection?: ConnectionForRun }): Promise<PropOptionsResult> {
  const action = getAction(input.piece, input.action)
  const loader = (action.props[input.prop] as unknown as { options?: unknown } | undefined)?.options
  if (typeof loader !== 'function') {
    throw ApplicationFailure.nonRetryable(`"${input.prop}" has no list of choices`)
  }
  const unlocked = connection ? await unlockConnection(input.accountId, connection, input.piece) : undefined
  const secrets = unlocked?.secrets ?? []
  const literal = Object.fromEntries(Object.entries(input.input ?? {}).filter(([, value]) => !(typeof value === 'string' && value.includes('{{'))))
  const ctx = buildPieceContext({ accountId: input.accountId, flowId: 'options', runId: 'options', stepName: input.prop, invocation: input.prop, auth: unlocked?.auth, propsValue: literal })
  try {
    const result = await (loader as OptionsLoader)({ auth: unlocked?.auth, ...literal }, ctx)
    return redact(
      {
        options: (result.options ?? []).slice(0, MAX_OPTIONS).map((option) => ({ label: String(option.label ?? option.value), value: option.value })),
        disabled: Boolean(result.disabled),
        placeholder: result.placeholder,
      },
      secrets,
    )
  } catch (error) {
    throw failure(error, secrets)
  }
}
