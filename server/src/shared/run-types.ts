import type { PieceStep, Step } from '../dsl'

export const PIECES_TASK_QUEUE = 'pieces'

export type StepRecord = {
  status: 'succeeded' | 'failed'
  output?: unknown
  error?: string
}

export type RunContext = {
  trigger: unknown
  steps: Record<string, StepRecord>
  loop?: { item: unknown; index: number }
}

export type EncryptedEnvelope = {
  encryptedDataKey: string
  iv: string
  authTag: string
  ciphertext: string
}

export type ConnectionForRun = {
  connectionId: string
  piece: string
  method?: string
  authType: string
  version: number
  refreshAfter?: string
  envelope: EncryptedEnvelope
}

export type InterpretFlowInput = {
  accountId: string
  flowId: string
  flowVersion: number
  runId: string
  steps: Step[]
  trigger: unknown
  maxSteps: number
  depth: number
}

export type InterpretFlowResult = { status: 'succeeded' | 'failed'; error?: string; outputs?: Record<string, unknown> }

export type TestStepInput = {
  accountId: string
  flowId: string
  runId: string
  step: PieceStep
  context: RunContext
}

export type RunPieceActionInput = {
  accountId: string
  flowId: string
  runId: string
  invocation: string
  step: PieceStep
  context: RunContext
  connection?: ConnectionForRun
}

export type PropOptionsInput = {
  accountId: string
  piece: string
  action: string
  prop: string
  input: Record<string, unknown>
  connectionId?: string
}

export type PropOptionsResult = { options: { label: string; value: unknown }[]; disabled: boolean; placeholder?: string }

export type ScheduledTriggerInput = { accountId: string; flowId: string }

export type ConnectionRefreshInput = { accountId: string; connectionId: string }

export type RefreshedCredential = { envelope: EncryptedEnvelope; refreshAfter?: string }

export type SignInExchangeInput = {
  accountId: string
  connectionId: string
  piece: string
  props: Record<string, unknown>
  code: string
  redirectUri: string
  codeVerifier?: string
}

export const isDue = (refreshAfter: string | undefined, now: number) => Boolean(refreshAfter && now >= Date.parse(refreshAfter))
