import type { AuthForm, Step, TriggerConfig, TriggerType } from '@dsl'

export type {
  AuthForm,
  BranchStep,
  SwitchStep,
  SplitOutStep,
  AggregateStep,
  CallFlowStep,
  Condition,
  ConditionOperator,
  EventFilter,
  FileKind,
  InputField,
  LoopStep,
  MediaFile,
  PieceStep,
  ScheduleSpec,
  SearchQuery,
  Step,
  StepKind,
  StepOf,
  TestSetup,
  TriggerConfig,
  TriggerType,
  WaitStep,
  WaitUnit,
} from '@dsl'

export type Trigger = TriggerConfig

export type Flow = {
  _id?: string
  name: string
  enabled: boolean
  version?: number
  trigger: TriggerConfig
  steps: Step[]
  layout?: Record<string, { x: number; y: number }>
  webhookUrl?: string
  nextRuns?: string[]
  updatedAt?: string
}

export type FlowVersion = { flowId: string; name: string; version: number; trigger: TriggerConfig; steps: Step[]; webhookUrl?: string }

export type CatalogProp = {
  type: string
  displayName?: string
  description?: string
  required: boolean
  defaultValue?: unknown
  options?: { label: string; value: unknown }[]
  properties?: Record<string, CatalogProp>
  refreshers?: string[]
}

export type CatalogAction = { name: string; displayName: string; description: string; props: Record<string, CatalogProp>; unverified: boolean }

export type CatalogPiece = {
  name: string
  section: string
  displayName: string
  description?: string
  logoUrl?: string
  needsConnection: boolean
  auth: AuthForm[]
  actions: CatalogAction[]
}

export type Connection = { _id: string; name: string; piece: string; method?: string; status?: 'active' | 'needs_reconnect'; problem?: string; createdAt: string }

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelling' | 'cancelled' | 'skipped'

export type RerunMode = 'start' | 'failed'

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

export type RunWaitReason = 'timer' | 'rate-limit' | 'called-flow' | 'polling'

export type RunCurrent = { step: string; state: 'running' | 'waiting'; reason?: RunWaitReason; since: string; until?: string }

export type RunSummary = {
  _id: string
  flowId: string
  flowName: string
  flowVersion: number
  source: TriggerType
  status: RunStatus
  queue: string
  itemCount: number
  depth: number
  batches: number
  activeMs: number
  error?: string
  stoppedAt?: string
  current?: RunCurrent
  rerunOf?: string
  rerunMode?: RerunMode
  createdAt: string
  startedAt?: string
  finishedAt?: string
}

export type RunStepRecord = {
  name: string
  itemIndex: number
  status: 'succeeded' | 'failed' | 'detached'
  input?: unknown
  output?: unknown
  error?: string
  httpStatus?: number
  httpHeaders?: Record<string, string>
  attempts?: number
  finishedAt: string
}

export type Run = RunSummary & {
  startedBy?: string
  parentRunId?: string
  trigger: RunTriggerContext
  steps: RunStepRecord[]
  items: { json: unknown }[]
}
