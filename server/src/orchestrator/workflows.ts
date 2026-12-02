import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  ChildWorkflowFailure,
  continueAsNew,
  ContinueAsNew,
  executeChild,
  isCancellation,
  ParentClosePolicy,
  patched,
  proxyActivities,
  proxyLocalActivities,
  sleep,
  startChild,
  workflowInfo,
} from '@temporalio/workflow'
import { describeDuration, MAX_LOOP_ITEMS, waitMilliseconds } from '../dsl/flow'
import type { Step, StepKind, StepOf } from '../dsl/flow'
import { isDue, LOOP_HISTORY_LIMIT, MAX_RATE_LIMIT_RETRIES, PLACEHOLDER_GENERATION, RATE_LIMIT_BASE_WAIT_MS, WORKFLOW_GENERATION } from '../shared/run-types'
import type {
  BatchItemResult,
  ConnectionForRun,
  ConnectionRefreshInput,
  CurrentStepInput,
  DetachedStepInput,
  EvaluateSwitchInput,
  InterpretFlowInput,
  InterpretFlowResult,
  LoopFrame,
  PropOptionsInput,
  PropOptionsResult,
  RefreshedCredential,
  RunWaitReason,
  ScheduledSearchInput,
  SignInExchangeInput,
  StepMeta,
  StepRecordInput,
  TestStepInput,
} from '../shared/run-types'
import type * as orchestratorActivities from './activities'
import type * as runnerActivities from '../runner/activities'

const bookkeeping = proxyLocalActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '1 second' },
})

const { loadConnection, markRun, recordSteps, collectRunOutputs, copyRunState, checkEligibility, startCalledFlow, saveRefreshedConnection, markConnectionNeedsReconnect } = bookkeeping

const { markCurrent } = proxyLocalActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '5 seconds',
  retry: { maximumAttempts: 1 },
})

const { ensureFreshConnection } = proxyActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '3 minutes',
  retry: { maximumAttempts: 2 },
})

const { runSearchAndAdmit, refreshDueConnections, sweepFlowStates } = proxyActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 3 },
})

const apiBatch = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
})

const apiBatchRetrying = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds' },
})

const transferBatch = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
})

const transferBatchRetrying = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds' },
})

const { evaluateConditions, evaluateSwitch, resolveLists, resolveUntil, splitOut, aggregateItems, runPieceAction } = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds' },
})

const { loadPropOptions } = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
})

const { refreshCredential, exchangeSignInCode } = proxyActivities<typeof runnerActivities>({
  startToCloseTimeout: '45 seconds',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds', nonRetryableErrorTypes: ['SignInRejected', 'CertificateError'] },
})

const CALL_FLOW_CONCURRENCY = 20
const DETACHED_CONCURRENCY = 10
const REFRESH_SCAN_MS = 60_000
const REFRESH_SCANS_PER_HISTORY = 24 * 60
const SWEEPS_PER_HISTORY = 30
const LIVE_STEP_PATCH = 'run-current-step'

class StepFailed extends Error {
  constructor(
    readonly stepName: string,
    message: string,
  ) {
    super(message)
  }
}

function failureMessage(error: unknown): string {
  if (error instanceof ActivityFailure && error.cause) return error.cause.message
  if (error instanceof ChildWorkflowFailure && error.cause) return error.cause.message
  return error instanceof Error ? error.message : String(error)
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size))
  return chunks
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index], index)
    }
  })
  await Promise.all(lanes)
  return results
}

const safeId = (text: string) => text.replace(/[^A-Za-z0-9_-]/g, '_')

async function connectionFor(accountId: string, connectionId: string): Promise<ConnectionForRun> {
  const connection = await loadConnection(accountId, connectionId)
  if (!isDue(connection.refreshAfter, Date.now())) return connection
  await ensureFreshConnection({ accountId, connectionId })
  return loadConnection(accountId, connectionId)
}

type Counters = { activeMs: number; batches: number; sinceContinue: number }

type BatchHost = { accountId: string; runId: string; flowId: string; depth: number; counters: Counters; live: boolean }

type RunState = Counters & { input: InterpretFlowInput; currentStep: string; topIndex: number; nextItemIndex: number; live: boolean }

type Scope = { items: number[]; loop: LoopFrame[]; prefix: string }

type ItemOutcome = { ok: true } | { ok: false; error: string }

interface StepRunner<K extends StepKind> {
  run(step: StepOf<K>, state: RunState, scope: Scope): Promise<void | number[]>
}

const metaOf = (state: RunState, step: StepOf<'piece'>): StepMeta => state.input.engine.steps[step.name] ?? { transfer: false, idempotent: false }

const hostOf = (state: RunState): BatchHost => ({ accountId: state.input.accountId, runId: state.input.runId, flowId: state.input.flowId, depth: state.input.depth, counters: state, live: state.live })

async function showLive(input: CurrentStepInput): Promise<void> {
  try {
    await markCurrent(input)
  } catch (error) {
    if (isCancellation(error)) throw error
  }
}

const showWaiting = (runId: string, step: string, op: string, reason: RunWaitReason, until?: number) =>
  showLive({ runId, step, op, state: 'waiting', open: true, reason, until: until === undefined ? undefined : new Date(until).toISOString() })

const clearWaiting = (runId: string, step: string, op: string) => showLive({ runId, step, op })

function record(state: { input: { accountId: string; runId: string } } | BatchHost, records: StepRecordInput[], generation = WORKFLOW_GENERATION): Promise<void> {
  const { accountId, runId } = 'input' in state ? state.input : state
  return recordSteps({ accountId, runId, records, generation })
}

function batchActivity(meta: StepMeta) {
  if (meta.transfer) return meta.idempotent ? transferBatchRetrying.runPieceBatch : transferBatch.runPieceBatch
  return meta.idempotent ? apiBatchRetrying.runPieceBatch : apiBatch.runPieceBatch
}

async function runBatchWithRetries(host: BatchHost, step: StepOf<'piece'>, name: string, items: number[], scope: Scope, connection: ConnectionForRun | undefined, meta: StepMeta): Promise<Map<number, ItemOutcome>> {
  const outcomes = new Map<number, ItemOutcome>()
  const run = batchActivity(meta)
  let pending = items
  let attempt = 1
  let providerRetries = 0
  for (;;) {
    let results: BatchItemResult[]
    try {
      const result = await run({ accountId: host.accountId, runId: host.runId, flowId: host.flowId, depth: host.depth, items: pending, loop: scope.loop, prefix: scope.prefix, step, name, connection, attempt, meta, live: host.live })
      host.counters.activeMs += result.elapsedMs
      host.counters.batches += 1
      host.counters.sinceContinue += 1
      results = result.results
    } catch (error) {
      if (isCancellation(error)) throw error
      if (host.live && error instanceof ActivityFailure) await showLive({ runId: host.runId, step: name, op: `batch:${error.activityId}` })
      const message = failureMessage(error)
      for (const index of pending) outcomes.set(index, { ok: false, error: message })
      await record(host, pending.map((index) => ({ name, itemIndex: index, status: 'failed', error: message, attempts: attempt })))
      return outcomes
    }
    const rateLimited = results.filter((result): result is Extract<BatchItemResult, { ok: false }> => !result.ok && Boolean(result.rateLimited))
    for (const result of results) {
      if (result.ok) outcomes.set(result.index, { ok: true })
      else if (!result.rateLimited) outcomes.set(result.index, { ok: false, error: result.error })
    }
    if (rateLimited.length === 0) return outcomes
    const providerLimited = rateLimited.filter((result) => !result.rateLimited?.local)
    if (providerLimited.length) providerRetries += 1
    let retrying = rateLimited
    if (providerRetries > MAX_RATE_LIMIT_RETRIES && providerLimited.length) {
      const records: StepRecordInput[] = []
      for (const result of providerLimited) {
        const message = `Still rate limited after ${MAX_RATE_LIMIT_RETRIES} retries: ${result.error}`
        outcomes.set(result.index, { ok: false, error: message })
        records.push({ name, itemIndex: result.index, status: 'failed', error: message, httpStatus: result.httpStatus, httpHeaders: result.httpHeaders, attempts: attempt })
      }
      await record(host, records)
      retrying = rateLimited.filter((result) => result.rateLimited?.local)
      if (retrying.length === 0) return outcomes
    }
    const hinted = retrying.map((result) => result.rateLimited?.retryAfterMs).filter((value): value is number => typeof value === 'number')
    const waitMs = providerLimited.length && !hinted.length ? RATE_LIMIT_BASE_WAIT_MS * 2 ** Math.max(0, providerRetries - 1) : Math.max(...hinted, 1000)
    const waitOp = `retry:${pending[0]}`
    if (host.live) await showWaiting(host.runId, name, waitOp, 'rate-limit', Date.now() + waitMs)
    await sleep(waitMs)
    if (host.live) await clearWaiting(host.runId, name, waitOp)
    pending = retrying.map((result) => result.index)
    attempt += 1
  }
}

function checkBudget(state: RunState, name: string): void {
  if (state.activeMs > state.input.plan.activeTimeMs) {
    throw new StepFailed(name, `The run used its active-time budget of ${Math.round(state.input.plan.activeTimeMs / 1000)} seconds`)
  }
}

class PieceRunner implements StepRunner<'piece'> {
  async run(step: StepOf<'piece'>, state: RunState, scope: Scope): Promise<void> {
    const { input } = state
    const name = `${scope.prefix}${step.name}`
    const meta = metaOf(state, step)
    if (step.detached) {
      const detached: DetachedStepInput = { accountId: input.accountId, runId: input.runId, flowId: input.flowId, depth: input.depth, items: scope.items, loop: scope.loop, prefix: scope.prefix, step, name, meta, batchSize: Math.min(meta.transfer ? input.engine.transferBatchSize : input.engine.batchSize, meta.transfer ? 5 : 20) }
      await record(state, scope.items.map((index) => ({ name, itemIndex: index, status: 'detached' })), PLACEHOLDER_GENERATION)
      await startChild(runDetachedStep, {
        workflowId: `${input.runId}-${safeId(name)}-${scope.items[0] ?? 0}`,
        taskQueue: input.engine.backgroundQueue,
        parentClosePolicy: ParentClosePolicy.ABANDON,
        args: [detached],
      })
      return
    }
    let connection: ConnectionForRun | undefined
    try {
      connection = step.connectionId ? await connectionFor(input.accountId, step.connectionId) : undefined
    } catch (error) {
      if (isCancellation(error)) throw error
      const message = failureMessage(error)
      await record(state, scope.items.map((index) => ({ name, itemIndex: index, status: 'failed', error: message })))
      throw new StepFailed(name, message)
    }
    const size = Math.min(meta.transfer ? input.engine.transferBatchSize : input.engine.batchSize, meta.transfer ? 5 : 20)
    const batches = chunk(scope.items, size)
    const host = hostOf(state)
    const outcomes = await mapLimit(batches, input.engine.maxBatchesInFlight, (items) => runBatchWithRetries(host, step, name, items, scope, connection, meta))
    const failures: { index: number; error: string }[] = []
    for (const batch of outcomes) {
      for (const [index, outcome] of batch) {
        if (!outcome.ok) failures.push({ index, error: outcome.error })
      }
    }
    checkBudget(state, name)
    if (failures.length && (step.onError ?? 'fail') === 'fail') {
      failures.sort((left, right) => left.index - right.index)
      const summary = scope.items.length === 1 ? failures[0].error : `${failures.length} of ${scope.items.length} items failed; first: ${failures[0].error}`
      throw new StepFailed(name, summary)
    }
  }
}

class CallFlowRunner implements StepRunner<'callFlow'> {
  async run(step: StepOf<'callFlow'>, state: RunState, scope: Scope): Promise<void> {
    const { input } = state
    const name = `${scope.prefix}${step.name}`
    const records: StepRecordInput[] = []
    let firstError: string | undefined
    if (step.wait && state.live) await showWaiting(input.runId, name, 'called-flow', 'called-flow')
    await mapLimit(scope.items, CALL_FLOW_CONCURRENCY, async (index) => {
      try {
        const started = await startCalledFlow({
          accountId: input.accountId,
          runId: input.runId,
          items: [index],
          loop: scope.loop,
          prefix: scope.prefix,
          flowId: step.flowId,
          value: step.input,
          parent: { flowId: input.flowId, runId: input.runId, depth: input.depth, queue: input.queue },
          wait: step.wait,
          childRunId: `${input.runId}-call-${safeId(name)}-${index}`,
        })
        if (started.skipped) throw new Error(started.skipped)
        if (!step.wait || !started.input) {
          records.push({ name, itemIndex: index, status: 'succeeded', output: { runId: started.runId, status: 'started' } })
          return
        }
        const result = await executeChild(interpretFlow, { workflowId: started.runId, args: [started.input], taskQueue: input.queue, parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL })
        if (result.status !== 'succeeded') throw new Error(`The called flow ${result.status}: ${result.error ?? 'no details'}`)
        records.push({ name, itemIndex: index, status: 'succeeded', output: { runId: started.runId, status: result.status, outputs: result.outputs } })
      } catch (error) {
        if (isCancellation(error)) throw error
        const message = failureMessage(error)
        firstError ??= message
        records.push({ name, itemIndex: index, status: 'failed', error: message })
      }
    })
    await record(state, records)
    if (step.wait && state.live) await clearWaiting(input.runId, name, 'called-flow')
    if (firstError !== undefined) throw new StepFailed(name, firstError)
  }
}

class WaitRunner implements StepRunner<'wait'> {
  async run(step: StepOf<'wait'>, state: RunState, scope: Scope): Promise<void> {
    const name = `${scope.prefix}${step.name}`
    const startedAt = new Date().toISOString()
    if (step.mode === 'until') {
      let resolved: { index: number; until: string }[]
      try {
        resolved = await resolveUntil({ accountId: state.input.accountId, runId: state.input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, until: step.until ?? '', name })
      } catch (error) {
        if (isCancellation(error)) throw error
        const message = failureMessage(error)
        await record(state, scope.items.map((itemIndex) => ({ name, itemIndex, status: 'failed', error: message })))
        throw new StepFailed(name, message)
      }
      const groups = new Map<string, number[]>()
      for (const entry of resolved) groups.set(entry.until, [...(groups.get(entry.until) ?? []), entry.index])
      if (state.live) await showWaiting(state.input.runId, name, 'timer', 'timer', Array.from(groups.keys()).reduce((latest, until) => Math.max(latest, Date.parse(until)), Date.now()))
      await Promise.all(Array.from(groups, async ([until, items]) => {
        await sleep(Math.max(0, Date.parse(until) - Date.now()))
        await record(state, items.map((itemIndex) => ({ name, itemIndex, status: 'succeeded', output: { until, startedAt, resumedAt: new Date().toISOString() } })))
      }))
    } else {
      if (state.live) await showWaiting(state.input.runId, name, 'timer', 'timer', Date.now() + waitMilliseconds(step))
      await sleep(waitMilliseconds(step))
      const output = { waited: describeDuration(step.duration ?? 0, step.unit ?? 'seconds'), startedAt, resumedAt: new Date().toISOString() }
      await record(state, scope.items.map((index) => ({ name, itemIndex: index, status: 'succeeded', output })))
    }
    if (state.live) await clearWaiting(state.input.runId, name, 'timer')
  }
}

class SwitchRunner implements StepRunner<'switch'> {
  async run(step: StepOf<'switch'>, state: RunState, scope: Scope): Promise<void> {
    const name = `${scope.prefix}${step.name}`
    let routes: string[]
    try {
      const request: EvaluateSwitchInput = { accountId: state.input.accountId, runId: state.input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, rules: step.rules.map(({ name: ruleName, condition }) => ({ name: ruleName, condition })), name }
      routes = await evaluateSwitch(request)
    } catch (error) {
      if (isCancellation(error)) throw error
      throw new StepFailed(name, failureMessage(error))
    }
    for (const rule of step.rules) {
      const items = scope.items.filter((_, position) => routes[position] === rule.name)
      if (items.length) await executeSteps(state, rule.steps, { ...scope, items }, false)
    }
    const fallback = scope.items.filter((_, position) => routes[position] === 'fallback')
    if (fallback.length) await executeSteps(state, step.fallback, { ...scope, items: fallback }, false)
  }
}

class SplitOutRunner implements StepRunner<'splitOut'> {
  async run(step: StepOf<'splitOut'>, state: RunState, scope: Scope): Promise<number[]> {
    const name = `${scope.prefix}${step.name}`
    try {
      const result = await splitOut({ accountId: state.input.accountId, runId: state.input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, name, list: step.list, startIndex: state.nextItemIndex, maxItems: state.input.engine.maxItemsPerRun })
      state.nextItemIndex = result.nextIndex
      return result.indexes
    } catch (error) {
      if (isCancellation(error)) throw error
      const message = failureMessage(error)
      await record(state, scope.items.map((itemIndex) => ({ name, itemIndex, status: 'failed', error: message })))
      throw new StepFailed(name, message)
    }
  }
}

class AggregateRunner implements StepRunner<'aggregate'> {
  async run(step: StepOf<'aggregate'>, state: RunState, scope: Scope): Promise<number[]> {
    const name = `${scope.prefix}${step.name}`
    try {
      await aggregateItems({ accountId: state.input.accountId, runId: state.input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, name, field: step.field })
      return scope.items.slice(0, 1)
    } catch (error) {
      if (isCancellation(error)) throw error
      const message = failureMessage(error)
      await record(state, scope.items.map((itemIndex) => ({ name, itemIndex, status: 'failed', error: message })))
      throw new StepFailed(name, message)
    }
  }
}

class BranchRunner implements StepRunner<'branch'> {
  async run(step: StepOf<'branch'>, state: RunState, scope: Scope): Promise<void> {
    const { input } = state
    const name = `${scope.prefix}${step.name}`
    let matches: boolean[]
    try {
      matches = await evaluateConditions({ accountId: input.accountId, runId: input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, condition: step.condition, name })
    } catch (error) {
      if (isCancellation(error)) throw error
      throw new StepFailed(name, failureMessage(error))
    }
    const matched = scope.items.filter((_, position) => matches[position])
    const unmatched = scope.items.filter((_, position) => !matches[position])
    if (matched.length) await executeSteps(state, step.then, { ...scope, items: matched }, false)
    if (unmatched.length) await executeSteps(state, step.else, { ...scope, items: unmatched }, false)
  }
}

class LoopRunner implements StepRunner<'loop'> {
  async run(step: StepOf<'loop'>, state: RunState, scope: Scope): Promise<void> {
    const { input } = state
    const name = `${scope.prefix}${step.name}`
    let lengths: number[]
    try {
      ;({ lengths } = await resolveLists({ accountId: input.accountId, runId: input.runId, items: scope.items, loop: scope.loop, prefix: scope.prefix, expression: step.items, name }))
    } catch (error) {
      if (isCancellation(error)) throw error
      const message = failureMessage(error)
      await record(state, scope.items.map((index) => ({ name, itemIndex: index, status: 'failed', error: message })))
      throw new StepFailed(name, message)
    }
    const longest = Math.max(0, ...lengths)
    if (longest > MAX_LOOP_ITEMS) throw new StepFailed(name, `The list has ${longest} items; a loop can handle at most ${MAX_LOOP_ITEMS}`)
    for (let position = 0; position < longest; position++) {
      if (workflowInfo().historyLength > LOOP_HISTORY_LIMIT) {
        throw new StepFailed(name, `The loop stopped at element ${position} of ${longest} because the run history is too large; split the list across runs or flows`)
      }
      const items = scope.items.filter((_, at) => lengths[at] > position)
      if (items.length === 0) continue
      await executeSteps(state, step.steps, { items, loop: [...scope.loop, { name, index: position }], prefix: `${name}[${position}].` }, false)
    }
    await record(state, scope.items.map((index, at) => ({ name, itemIndex: index, status: 'succeeded', output: { count: lengths[at] } })))
  }
}

const RUNNERS: { [K in StepKind]: StepRunner<K> } = {
  piece: new PieceRunner(),
  callFlow: new CallFlowRunner(),
  wait: new WaitRunner(),
  branch: new BranchRunner(),
  switch: new SwitchRunner(),
  splitOut: new SplitOutRunner(),
  aggregate: new AggregateRunner(),
  loop: new LoopRunner(),
}

async function executeSteps(state: RunState, steps: Step[], scope: Scope, topLevel: boolean, startAt = 0): Promise<void> {
  let items = scope.items
  for (let index = startAt; index < steps.length; index++) {
    if (items.length === 0) break
    const step = steps[index]
    if (topLevel) state.topIndex = index
    state.currentStep = `${scope.prefix}${step.name}`
    const runner = RUNNERS[step.kind] as StepRunner<StepKind>
    const next = await runner.run(step as never, state, { ...scope, items })
    if (next) items = next
    if (topLevel && index < steps.length - 1 && state.sinceContinue >= state.input.engine.continueAfterBatches) {
      await markRun({ runId: state.input.runId, status: 'running', activeMs: state.activeMs, batches: state.batches })
      await continueAsNew<typeof interpretFlow>({ ...state.input, resume: { nextStepIndex: index + 1, activeMs: state.activeMs, batches: state.batches, continued: true, itemIndexes: items, nextItemIndex: state.nextItemIndex } })
    }
  }
}

export async function interpretFlow(input: InterpretFlowInput): Promise<InterpretFlowResult> {
  const state: RunState = { input, activeMs: input.resume?.activeMs ?? 0, batches: input.resume?.batches ?? 0, sinceContinue: 0, currentStep: '', topIndex: input.resume?.nextStepIndex ?? 0, nextItemIndex: input.resume?.nextItemIndex ?? input.itemCount, live: patched(LIVE_STEP_PATCH) }
  const scope: Scope = { items: input.resume?.itemIndexes ?? Array.from({ length: input.itemCount }, (_, index) => index), loop: [], prefix: '' }
  const startAt = input.resume?.nextStepIndex ?? 0
  try {
    if (!input.resume?.continued) {
      const eligibility = await checkEligibility({ accountId: input.accountId, flowId: input.flowId, runId: input.runId })
      if (!eligibility.eligible) {
        await markRun({ runId: input.runId, status: 'skipped', error: eligibility.reason })
        return { status: 'skipped', error: eligibility.reason }
      }
      if (input.resume?.sourceRunId) {
        const copied = await copyRunState({ accountId: input.accountId, sourceRunId: input.resume.sourceRunId, runId: input.runId, stepNames: input.resume.copySteps ?? [], topSteps: input.steps.slice(0, startAt).map(({ kind, name }) => ({ kind, name })) })
        scope.items = copied.itemIndexes
        state.nextItemIndex = copied.nextItemIndex
      }
    }
    await markRun({ runId: input.runId, status: 'running' })
    await executeSteps(state, input.steps, scope, true, startAt)
    const outputs = await collectRunOutputs(input.accountId, input.runId)
    await markRun({ runId: input.runId, status: 'succeeded', activeMs: state.activeMs, batches: state.batches })
    return { status: 'succeeded', outputs }
  } catch (error) {
    if (error instanceof ContinueAsNew) throw error
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(() => markRun({ runId: input.runId, status: 'cancelled', stoppedAt: state.currentStep, stoppedAtIndex: state.topIndex, activeMs: state.activeMs, batches: state.batches }))
      return { status: 'cancelled', error: `Cancelled at step "${state.currentStep}"` }
    }
    if (error instanceof StepFailed) {
      const message = `Step "${error.stepName}" failed: ${error.message}`
      await markRun({ runId: input.runId, status: 'failed', error: message, stoppedAt: error.stepName, stoppedAtIndex: state.topIndex, activeMs: state.activeMs, batches: state.batches })
      return { status: 'failed', error: message }
    }
    const message = failureMessage(error)
    await markRun({ runId: input.runId, status: 'failed', error: message, stoppedAt: state.currentStep, stoppedAtIndex: state.topIndex, activeMs: state.activeMs, batches: state.batches })
    throw ApplicationFailure.nonRetryable(message)
  }
}

export async function runDetachedStep(input: DetachedStepInput): Promise<void> {
  const host: BatchHost = { accountId: input.accountId, runId: input.runId, flowId: input.flowId, depth: input.depth ?? 0, counters: { activeMs: 0, batches: 0, sinceContinue: 0 }, live: false }
  let connection: ConnectionForRun | undefined
  try {
    connection = input.step.connectionId ? await connectionFor(input.accountId, input.step.connectionId) : undefined
  } catch (error) {
    const message = failureMessage(error)
    await record(host, input.items.map((index) => ({ name: input.name, itemIndex: index, status: 'failed', error: message })))
    return
  }
  const scope: Scope = { items: input.items, loop: input.loop, prefix: input.prefix }
  await mapLimit(chunk(input.items, input.batchSize), DETACHED_CONCURRENCY, (items) => runBatchWithRetries(host, input.step, input.name, items, scope, connection, input.meta))
}

export async function testStep(input: TestStepInput): Promise<{ status: 'succeeded' | 'failed'; output?: unknown; error?: string }> {
  try {
    const connection = input.step.connectionId ? await connectionFor(input.accountId, input.step.connectionId) : undefined
    const output = await runPieceAction({ ...input, connection })
    return { status: 'succeeded', output }
  } catch (error) {
    return { status: 'failed', error: failureMessage(error) }
  }
}

export async function refreshConnection(input: ConnectionRefreshInput): Promise<void> {
  const connection = await loadConnection(input.accountId, input.connectionId)
  if (!isDue(connection.refreshAfter, Date.now() + (input.marginMs ?? 0))) return
  let refreshed: RefreshedCredential
  try {
    refreshed = await refreshCredential({ accountId: input.accountId, connection })
  } catch (error) {
    const permanent = error instanceof ActivityFailure && error.cause instanceof ApplicationFailure && error.cause.nonRetryable
    if (permanent) await markConnectionNeedsReconnect({ accountId: input.accountId, connectionId: input.connectionId, problem: failureMessage(error) })
    throw ApplicationFailure.nonRetryable(`Could not renew the sign-in: ${failureMessage(error)}`, 'RefreshFailed')
  }
  await saveRefreshedConnection({ accountId: input.accountId, connectionId: input.connectionId, ...refreshed, expectedVersion: connection.version })
}

export async function credentialRefresh(scans = 0): Promise<void> {
  for (let done = scans; done < REFRESH_SCANS_PER_HISTORY; done++) {
    await refreshDueConnections()
    await sleep(REFRESH_SCAN_MS)
  }
  await continueAsNew<typeof credentialRefresh>(0)
}

export async function archivalSweep(intervalMs: number, sweeps = 0): Promise<void> {
  for (let done = sweeps; done < SWEEPS_PER_HISTORY; done++) {
    await sweepFlowStates()
    await sleep(intervalMs)
  }
  await continueAsNew<typeof archivalSweep>(intervalMs, 0)
}

export async function signInExchange(input: SignInExchangeInput): Promise<RefreshedCredential> {
  return exchangeSignInCode(input)
}

export async function scheduledSearch(input: ScheduledSearchInput): Promise<orchestratorActivities.ScheduledSummary> {
  return runSearchAndAdmit(input)
}

export async function propOptions(input: PropOptionsInput): Promise<PropOptionsResult> {
  try {
    const connection = input.connectionId ? await connectionFor(input.accountId, input.connectionId) : undefined
    return await loadPropOptions({ input, connection })
  } catch (error) {
    return { options: [], disabled: true, placeholder: `Could not load the choices: ${failureMessage(error)}` }
  }
}
