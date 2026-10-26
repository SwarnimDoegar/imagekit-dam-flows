import { ApplicationFailure } from '@temporalio/activity'
import { authMethods, isRefreshable, SignInError, type PieceAuthValue } from '../auth'
import { compareValues, resolveTemplates, type Condition } from '../dsl'
import { decryptSecret, encryptSecret } from '../shared/aws'
import { isRunnable } from '../shared/catalog'
import type { ConnectionForRun, PropOptionsInput, PropOptionsResult, RefreshedCredential, RunContext, RunPieceActionInput, SignInExchangeInput } from '../shared/run-types'
import { buildPieceContext, finalizeOutput, hydrateOutputs, maskText, normalizeProps, redact, secretStrings } from './ap-context'
import { authTypes, getAction, getPiece } from './piece-registry'

const pieceStore = new Map<string, unknown>()

const CERTIFICATE_ERROR = /self[- ]signed certificate|certificate has expired|unable to verify the first certificate|CERT_|ERR_TLS_CERT/i

const MAX_OPTIONS = 1000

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
  invocation: string
  step: RunPieceActionInput['step']
  context: RunContext
  unlocked?: Unlocked
}

export async function executePieceAction({ accountId, flowId, runId, invocation, step, context, unlocked }: ExecuteParams): Promise<unknown> {
  const secrets = unlocked?.secrets ?? []
  try {
    const action = getAction(step.piece, step.action)
    const hydrated = await hydrateOutputs(accountId, context)
    const resolvedInput = resolveTemplates(step.input, hydrated) as Record<string, unknown>
    const propsValue = await normalizeProps(action.props, resolvedInput, accountId)
    const ctx = buildPieceContext({ accountId, flowId, runId, stepName: step.name, invocation, auth: unlocked?.auth, propsValue, store: pieceStore })
    const output = await action.run(ctx)
    return await finalizeOutput(accountId, runId, invocation, output, secrets)
  } catch (error) {
    throw failure(error, secrets)
  }
}

export async function runPieceAction({ accountId, flowId, runId, invocation, step, context, connection }: RunPieceActionInput): Promise<unknown> {
  if (!isRunnable(step.piece, step.action)) {
    throw ApplicationFailure.nonRetryable(`"${step.piece}.${step.action}" is not available in DAM Flows`, 'ActionNotAvailable')
  }
  const unlocked = connection ? await unlockConnection(accountId, connection, step.piece) : undefined
  return executePieceAction({ accountId, flowId, runId, invocation, step, context, unlocked })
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

export async function evaluateCondition(condition: Condition, context: RunContext): Promise<boolean> {
  return compareValues(condition.operator, resolveTemplates(condition.left, context), resolveTemplates(condition.right, context))
}

export async function resolveItems(expression: string, context: RunContext): Promise<unknown[]> {
  const value = resolveTemplates(expression, context)
  if (!Array.isArray(value)) {
    throw ApplicationFailure.nonRetryable(`Loop items "${expression}" did not resolve to a list`, 'NotAList')
  }
  return value
}

export async function resolveValue(value: unknown, context: RunContext): Promise<unknown> {
  return resolveTemplates(value, context)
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
  const ctx = buildPieceContext({ accountId: input.accountId, flowId: 'options', runId: 'options', stepName: input.prop, invocation: input.prop, auth: unlocked?.auth, propsValue: literal, store: pieceStore })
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
