import type { Condition, PieceStep, Step, TriggerType } from '../dsl'

export const PRIORITY_ENGINE = 1
export const PRIORITY_CUSTOMER = 3

export const MAX_RATE_LIMIT_RETRIES = 10
export const RATE_LIMIT_BASE_WAIT_MS = 5000

export const WORKFLOW_GENERATION = 1_000_000

export const PLACEHOLDER_GENERATION = 0

export const LOOP_HISTORY_LIMIT = 40_000

export type RunItem = { json: unknown }

export type RunWaitReason = 'timer' | 'rate-limit' | 'called-flow' | 'polling'

export type RunCurrentChange = { op: string; state?: 'running' | 'waiting'; open?: boolean; reason?: RunWaitReason; until?: string }

export type CurrentStepInput = RunCurrentChange & { runId: string; step: string }

export type RunTriggerContext = {
  kind: TriggerType
  at: string
  user?: string
  inputs?: Record<string, unknown>
  event?: unknown
  scheduledAt?: string
  search?: unknown
  headers?: Record<string, string>
  calledBy?: { flowId: string; runId: string }
  payload?: unknown
}

export type StepRecord = {
  status: 'succeeded' | 'failed' | 'detached'
  output?: unknown
  error?: string
  httpStatus?: number
  httpHeaders?: Record<string, string>
  attempts?: number
}

export type ItemContext = {
  trigger: RunTriggerContext
  item: unknown
  steps: Record<string, StepRecord>
  loop?: { item: unknown; index: number }
}

export type LoopFrame = { name: string; index: number }

export type StepMeta = { transfer: boolean; idempotent: boolean }

export type EngineLimits = {
  batchSize: number
  maxItemsPerRun: number
  transferBatchSize: number
  maxBatchesInFlight: number
  continueAfterBatches: number
  backgroundQueue: string
  steps: Record<string, StepMeta>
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

export type RunPlan = { weight: number; activeTimeMs: number }

export type ResumePoint = { nextStepIndex: number; activeMs: number; batches?: number; sourceRunId?: string; copySteps?: string[]; continued?: boolean; itemIndexes?: number[]; nextItemIndex?: number }

export type InterpretFlowInput = {
  accountId: string
  flowId: string
  flowVersion: number
  runId: string
  queue: string
  steps: Step[]
  trigger: RunTriggerContext
  itemCount: number
  plan: RunPlan
  depth: number
  engine: EngineLimits
  resume?: ResumePoint
}

export type InterpretFlowResult = { status: 'succeeded' | 'failed' | 'cancelled' | 'skipped'; error?: string; outputs?: Record<string, unknown> }

export type ItemSelection = { accountId: string; runId: string; items: number[]; loop: LoopFrame[]; prefix: string }

export type RunPieceBatchInput = ItemSelection & {
  flowId: string
  depth?: number
  step: PieceStep
  name: string
  connection?: ConnectionForRun
  attempt: number
  meta: StepMeta
  live?: boolean
}

export type BatchItemResult = { index: number; ok: true } | { index: number; ok: false; error: string; httpStatus?: number; httpHeaders?: Record<string, string>; rateLimited?: { retryAfterMs?: number; local?: boolean }; cancelled?: boolean }

export type RunPieceBatchResult = { results: BatchItemResult[]; elapsedMs: number }

export type DetachedStepInput = ItemSelection & { flowId: string; depth?: number; step: PieceStep; name: string; meta: StepMeta; batchSize: number }

export type EvaluateConditionsInput = ItemSelection & { condition: Condition; name: string }
export type EvaluateSwitchInput = ItemSelection & { rules: { name: string; condition: Condition }[]; name: string }
export type ResolveUntilInput = ItemSelection & { until: string; name: string }
export type SplitOutInput = ItemSelection & { list: string; name: string; startIndex: number; maxItems: number }
export type AggregateInput = ItemSelection & { field: string; name: string }

export type ResolveListsInput = ItemSelection & { expression: string; name: string }

export type ResolveValuesInput = ItemSelection & { value: unknown }

export type StepRecordInput = { name: string; itemIndex: number; status: StepRecord['status']; input?: unknown; output?: unknown; error?: string; httpStatus?: number; httpHeaders?: Record<string, string>; attempts?: number }

export type RecordStepsInput = { accountId: string; runId: string; records: StepRecordInput[]; generation: number }

export type MarkRunInput = { runId: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'; error?: string; stoppedAt?: string; stoppedAtIndex?: number; activeMs?: number; batches?: number }

export type CopyRunStateInput = { accountId: string; sourceRunId: string; runId: string; stepNames: string[]; topSteps: { kind: Step['kind']; name: string }[] }

export type TestStepInput = {
  accountId: string
  flowId: string
  runId: string
  step: PieceStep
  context: ItemContext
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

export type ScheduledSearchInput = { accountId: string; flowId: string; runId: string; scheduledAt: string }

export type CallFlowRequest = ItemSelection & {
  flowId: string
  value: unknown
  parent: { flowId: string; runId: string; depth: number; queue: string }
  wait: boolean
  childRunId: string
}

export type EligibilityInput = { accountId: string; flowId: string; runId: string }

export type EligibilityResult = { eligible: true } | { eligible: false; reason: string }

export type CallFlowStarted = { runId: string; input?: InterpretFlowInput; skipped?: string }

export type ConnectionRefreshInput = { accountId: string; connectionId: string; marginMs?: number }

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
