import type { AuthForm, Step, TriggerConfig, TriggerType } from '@dsl'

export type {
  AuthForm,
  BranchStep,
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

export type RunSummary = {
  _id: string
  flowId: string
  flowName: string
  flowVersion: number
  source: TriggerType
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  error?: string
  createdAt: string
  finishedAt?: string
}

export type Run = RunSummary & {
  startedBy?: string
  parentRunId?: string
  trigger: unknown
  steps: { name: string; status: 'succeeded' | 'failed'; output?: unknown; error?: string; finishedAt: string }[]
}
