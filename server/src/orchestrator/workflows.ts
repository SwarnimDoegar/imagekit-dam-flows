import { ActivityFailure, ApplicationFailure, executeChild, ParentClosePolicy, proxyActivities, sleep } from '@temporalio/workflow'
import { describeDuration, MAX_CALL_DEPTH, MAX_LOOP_ITEMS, waitMilliseconds } from '../dsl/flow'
import type { Step, StepKind, StepOf } from '../dsl/flow'
import { isDue, PIECES_TASK_QUEUE } from '../shared/run-types'
import type { ConnectionForRun, ConnectionRefreshInput, InterpretFlowInput, InterpretFlowResult, PropOptionsInput, PropOptionsResult, RefreshedCredential, RunContext, ScheduledTriggerInput, SignInExchangeInput, TestStepInput } from '../shared/run-types'
import type * as orchestratorActivities from './activities'
import type * as runnerActivities from '../runner/activities'

const { loadConnection, markRun, recordStep, startCalledFlow, saveRefreshedConnection, markConnectionNeedsReconnect } = proxyActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5 },
})

const { ensureFreshConnection } = proxyActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '3 minutes',
  retry: { maximumAttempts: 2 },
})

const { startScheduledRuns } = proxyActivities<typeof orchestratorActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 3 },
})

const { runPieceAction, evaluateCondition, resolveItems, resolveValue } = proxyActivities<typeof runnerActivities>({
  taskQueue: PIECES_TASK_QUEUE,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 2, initialInterval: '2 seconds' },
})

const { loadPropOptions } = proxyActivities<typeof runnerActivities>({
  taskQueue: PIECES_TASK_QUEUE,
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
})

const { refreshCredential, exchangeSignInCode } = proxyActivities<typeof runnerActivities>({
  taskQueue: PIECES_TASK_QUEUE,
  startToCloseTimeout: '45 seconds',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds', nonRetryableErrorTypes: ['SignInRejected', 'CertificateError'] },
})

const MAX_RESULT_BYTES = 256 * 1024

class StepFailed extends Error {
  constructor(
    readonly stepName: string,
    message: string,
  ) {
    super(message)
  }
}

function failureMessage(error: unknown): string {
  if (error instanceof ActivityFailure && error.cause) {
    return error.cause.message
  }
  return error instanceof Error ? error.message : String(error)
}

async function connectionFor(accountId: string, connectionId: string): Promise<ConnectionForRun> {
  const connection = await loadConnection(accountId, connectionId)
  if (!isDue(connection.refreshAfter, Date.now())) return connection
  await ensureFreshConnection({ accountId, connectionId })
  return loadConnection(accountId, connectionId)
}

type RunState = { input: InterpretFlowInput; executed: number }

type Scope = { state: RunState; context: RunContext; recordName: string; prefix: string }

interface StepRunner<K extends StepKind> {
  run(step: StepOf<K>, scope: Scope): Promise<void>
}

async function record(scope: Scope, name: string, outcome: RunContext['steps'][string]): Promise<void> {
  scope.context.steps[name] = outcome
  await recordStep(scope.state.input.runId, scope.recordName, outcome)
}

async function guarded(step: Step, scope: Scope, work: () => Promise<unknown>): Promise<void> {
  try {
    const output = await work()
    await record(scope, step.name, { status: 'succeeded', output })
  } catch (error) {
    const message = failureMessage(error)
    await record(scope, step.name, { status: 'failed', error: message })
    throw new StepFailed(scope.recordName, message)
  }
}

class PieceRunner implements StepRunner<'piece'> {
  run(step: StepOf<'piece'>, scope: Scope): Promise<void> {
    const { input } = scope.state
    return guarded(step, scope, async () => {
      const connection = step.connectionId ? await connectionFor(input.accountId, step.connectionId) : undefined
      return runPieceAction({ accountId: input.accountId, flowId: input.flowId, runId: input.runId, invocation: scope.recordName, step, context: scope.context, connection })
    })
  }
}

class CallFlowRunner implements StepRunner<'callFlow'> {
  run(step: StepOf<'callFlow'>, scope: Scope): Promise<void> {
    return guarded(step, scope, async () => {
      const { input } = scope.state
      if (input.depth >= MAX_CALL_DEPTH) {
        throw new Error(`Flows can call other flows at most ${MAX_CALL_DEPTH} levels deep`)
      }
      const resolved = await resolveValue(step.input, scope.context)
      const started = await startCalledFlow({
        accountId: input.accountId,
        flowId: step.flowId,
        input: resolved,
        parent: { flowId: input.flowId, runId: input.runId, depth: input.depth },
        wait: step.wait,
      })
      if (!step.wait || !started.input) {
        return { runId: started.runId, status: 'started' }
      }
      const result = await executeChild(interpretFlow, { workflowId: started.runId, args: [started.input], parentClosePolicy: ParentClosePolicy.ABANDON })
      if (result.status === 'failed') {
        throw new Error(`The called flow failed: ${result.error ?? 'unknown error'}`)
      }
      return { runId: started.runId, status: result.status, outputs: result.outputs }
    })
  }
}

class WaitRunner implements StepRunner<'wait'> {
  async run(step: StepOf<'wait'>, scope: Scope): Promise<void> {
    const startedAt = new Date().toISOString()
    await sleep(waitMilliseconds(step))
    await record(scope, step.name, { status: 'succeeded', output: { waited: describeDuration(step.duration, step.unit), startedAt, resumedAt: new Date().toISOString() } })
  }
}

class BranchRunner implements StepRunner<'branch'> {
  async run(step: StepOf<'branch'>, scope: Scope): Promise<void> {
    const matched = await evaluateCondition(step.condition, scope.context)
    await record(scope, step.name, { status: 'succeeded', output: { branch: matched ? 'then' : 'else' } })
    await executeSteps(scope.state, matched ? step.then : step.else, scope.context, scope.prefix)
  }
}

class LoopRunner implements StepRunner<'loop'> {
  async run(step: StepOf<'loop'>, scope: Scope): Promise<void> {
    let items: unknown[]
    try {
      items = await resolveItems(step.items, scope.context)
      if (items.length > MAX_LOOP_ITEMS) throw new Error(`The list has ${items.length} items; a loop can handle at most ${MAX_LOOP_ITEMS}`)
    } catch (error) {
      const message = failureMessage(error)
      await record(scope, step.name, { status: 'failed', error: message })
      throw new StepFailed(scope.recordName, message)
    }
    const iterations: Record<string, unknown>[] = []
    for (const [index, item] of items.entries()) {
      const iterationContext: RunContext = { trigger: scope.context.trigger, steps: { ...scope.context.steps }, loop: { item, index } }
      await executeSteps(scope.state, step.steps, iterationContext, `${scope.recordName}[${index}].`)
      const outputs: Record<string, unknown> = {}
      for (const inner of step.steps) {
        outputs[inner.name] = iterationContext.steps[inner.name]?.output
      }
      iterations.push(outputs)
    }
    scope.context.steps[step.name] = { status: 'succeeded', output: { count: iterations.length, iterations } }
    await recordStep(scope.state.input.runId, scope.recordName, { status: 'succeeded', output: { count: iterations.length } })
  }
}

const RUNNERS: { [K in StepKind]: StepRunner<K> } = {
  piece: new PieceRunner(),
  callFlow: new CallFlowRunner(),
  wait: new WaitRunner(),
  branch: new BranchRunner(),
  loop: new LoopRunner(),
}

async function executeSteps(state: RunState, steps: Step[], context: RunContext, prefix: string): Promise<void> {
  for (const step of steps) {
    state.executed += 1
    if (state.executed > state.input.maxSteps) {
      throw new StepFailed(step.name, `Step limit reached: this plan allows ${state.input.maxSteps} steps per run`)
    }
    const runner = RUNNERS[step.kind] as StepRunner<StepKind>
    await runner.run(step as never, { state, context, recordName: `${prefix}${step.name}`, prefix })
  }
}

function collectOutputs(context: RunContext): Record<string, unknown> | undefined {
  const outputs: Record<string, unknown> = {}
  for (const [name, outcome] of Object.entries(context.steps)) {
    if (outcome.status === 'succeeded') outputs[name] = outcome.output
  }
  return JSON.stringify(outputs).length > MAX_RESULT_BYTES ? undefined : outputs
}

export async function testStep(input: TestStepInput): Promise<{ status: 'succeeded' | 'failed'; output?: unknown; error?: string }> {
  try {
    const connection = input.step.connectionId ? await connectionFor(input.accountId, input.step.connectionId) : undefined
    const output = await runPieceAction({ accountId: input.accountId, flowId: input.flowId, runId: input.runId, invocation: input.step.name, step: input.step, context: input.context, connection })
    return { status: 'succeeded', output }
  } catch (error) {
    return { status: 'failed', error: failureMessage(error) }
  }
}

export async function interpretFlow(input: InterpretFlowInput): Promise<InterpretFlowResult> {
  await markRun(input.runId, 'running')
  const context: RunContext = { trigger: input.trigger, steps: {} }
  try {
    await executeSteps({ input, executed: 0 }, input.steps, context, '')
    await markRun(input.runId, 'succeeded')
    return { status: 'succeeded', outputs: collectOutputs(context) }
  } catch (error) {
    if (error instanceof StepFailed) {
      const message = `Step "${error.stepName}" failed: ${error.message}`
      await markRun(input.runId, 'failed', message)
      return { status: 'failed', error: message }
    }
    const message = failureMessage(error)
    await markRun(input.runId, 'failed', message)
    throw ApplicationFailure.nonRetryable(message)
  }
}

export async function refreshConnection(input: ConnectionRefreshInput): Promise<void> {
  const connection = await loadConnection(input.accountId, input.connectionId)
  if (!isDue(connection.refreshAfter, Date.now())) return
  let refreshed: RefreshedCredential
  try {
    refreshed = await refreshCredential({ accountId: input.accountId, connection })
  } catch (error) {
    const permanent = error instanceof ActivityFailure && error.cause instanceof ApplicationFailure && error.cause.nonRetryable
    if (permanent) await markConnectionNeedsReconnect({ ...input, problem: failureMessage(error) })
    throw ApplicationFailure.nonRetryable(`Could not renew the sign-in: ${failureMessage(error)}`, 'RefreshFailed')
  }
  await saveRefreshedConnection({ ...input, ...refreshed, expectedVersion: connection.version })
}

export async function signInExchange(input: SignInExchangeInput): Promise<RefreshedCredential> {
  return exchangeSignInCode(input)
}

export async function scheduledTrigger(input: ScheduledTriggerInput): Promise<orchestratorActivities.ScheduledSummary> {
  return startScheduledRuns(input)
}

export async function propOptions(input: PropOptionsInput): Promise<PropOptionsResult> {
  try {
    const connection = input.connectionId ? await connectionFor(input.accountId, input.connectionId) : undefined
    return await loadPropOptions({ input, connection })
  } catch (error) {
    return { options: [], disabled: true, placeholder: `Could not load the choices: ${failureMessage(error)}` }
  }
}
