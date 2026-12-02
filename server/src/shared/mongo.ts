import { Collection, Db, MongoClient } from 'mongodb'
import { config, type Plan } from './config'
import type { MediaFile, ScheduleSpec, Step, TriggerConfig, TriggerType } from '../dsl'
import type { EncryptedEnvelope, ResumePoint, RunTriggerContext, RunWaitReason } from './run-types'
import { retry } from './retry'

export type { Plan } from './config'

export type NodeLayout = Record<string, { x: number; y: number }>

export type AccountDoc = { _id: string; name: string; plan: Plan; createdAt: Date; lastSeenAt: Date }

export type ConnectionStatus = 'active' | 'needs_reconnect'

export type ConnectionDoc = {
  _id: string
  accountId: string
  name: string
  piece: string
  authType: string
  method?: string
  version?: number
  status?: ConnectionStatus
  problem?: string
  refreshAfter?: string
  refreshedAt?: Date
  envelope: EncryptedEnvelope
  createdBy?: string
  createdAt: Date
}

export type FlowState = 'enabled' | 'disabled' | 'archived'

export type FlowDoc = {
  _id: string
  accountId: string
  name: string
  enabled: boolean
  state: FlowState
  stateChangedAt: Date
  version: number
  trigger: TriggerConfig
  steps: Step[]
  layout?: NodeLayout
  createdBy?: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}

export type FlowVersionDoc = {
  _id: string
  accountId: string
  flowId: string
  version: number
  name: string
  trigger: TriggerConfig
  steps: Step[]
  publishedBy?: string
  createdAt: Date
}

export const flowVersionId = (flowId: string, version: number) => `${flowId}:${version}`

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelling' | 'cancelled' | 'skipped'

export const RUN_CLOSED: RunStatus[] = ['succeeded', 'failed', 'cancelled', 'skipped']

export type RunSource = TriggerType

export type RerunMode = 'start' | 'failed'

export type RunCurrentOp = { state: 'running' | 'waiting'; reason?: RunWaitReason; until?: Date }

export type RunCurrent = { step: string; state: 'running' | 'waiting'; ops: Record<string, RunCurrentOp>; reason?: RunWaitReason; since: Date; until?: Date }

export type RunDoc = {
  _id: string
  accountId: string
  flowId: string
  flowName: string
  flowVersion: number
  source: RunSource
  status: RunStatus
  queue: string
  trigger: RunTriggerContext
  itemCount: number
  depth: number
  itemsReady?: boolean
  resume?: ResumePoint
  startedBy?: string
  parentRunId?: string
  rerunOf?: string
  rerunMode?: RerunMode
  error?: string
  stoppedAt?: string
  stoppedAtIndex?: number
  current?: RunCurrent
  activeMs: number
  batches: number
  createdAt: Date
  startedAt?: Date
  finishedAt?: Date
  expiresAt?: Date
}

export type RunStepStatus = 'succeeded' | 'failed' | 'detached'

export type RunStepDoc = {
  _id: string
  runId: string
  accountId: string
  name: string
  itemIndex: number
  status: RunStepStatus
  input?: unknown
  output?: unknown
  error?: string
  httpStatus?: number
  httpHeaders?: Record<string, string>
  attempts?: number
  generation?: number
  finishedAt: Date
  expiresAt?: Date
}

export type RunItemDoc = { _id: string; runId: string; accountId: string; index: number; json: unknown; parentIndex?: number; expiresAt?: Date }

export const runItemId = (runId: string, index: number) => `${runId}:${index}`

export const runStepId = (runId: string, name: string, itemIndex: number) => `${runId}:${itemIndex}:${name}`

export type ScheduleDoc = {
  _id: string
  accountId: string
  spec: ScheduleSpec
  timezone: string
  nextFireAt: Date
  leaseUntil?: Date
  leaseToken?: string
  updatedAt: Date
}

export type MediaFileDoc = MediaFile & { _id: string; accountId: string }

export type OAuthStateDoc = { _id: string; accountId: string; userId?: string; piece: string; method: string; name: string; props: Record<string, unknown>; codeVerifier?: string; createdAt: Date }

export type Collections = {
  db: Db
  accounts: Collection<AccountDoc>
  connections: Collection<ConnectionDoc>
  flows: Collection<FlowDoc>
  flowVersions: Collection<FlowVersionDoc>
  runs: Collection<RunDoc>
  runSteps: Collection<RunStepDoc>
  runItems: Collection<RunItemDoc>
  schedules: Collection<ScheduleDoc>
  mediaFiles: Collection<MediaFileDoc>
  oauthStates: Collection<OAuthStateDoc>
}

let cached: Promise<Collections> | undefined

export function getCollections(): Promise<Collections> {
  if (!cached) {
    cached = retry('mongo', async () => {
      const client = await new MongoClient(config.mongoUrl(), { ignoreUndefined: true }).connect()
      const db = client.db()
      const collections: Collections = {
        db,
        accounts: db.collection<AccountDoc>('accounts'),
        connections: db.collection<ConnectionDoc>('connections'),
        flows: db.collection<FlowDoc>('flows'),
        flowVersions: db.collection<FlowVersionDoc>('flow_versions'),
        runs: db.collection<RunDoc>('runs'),
        runSteps: db.collection<RunStepDoc>('run_steps'),
        runItems: db.collection<RunItemDoc>('run_items'),
        schedules: db.collection<ScheduleDoc>('schedules'),
        mediaFiles: client.db(config.mediaDb()).collection<MediaFileDoc>('files'),
        oauthStates: db.collection<OAuthStateDoc>('oauth_states'),
      }
      await collections.connections.createIndex({ accountId: 1, name: 1 }, { unique: true })
      await collections.connections.createIndex({ refreshAfter: 1 })
      await collections.flows.createIndex({ accountId: 1, 'trigger.type': 1, enabled: 1 })
      await collections.flows.createIndex({ state: 1, stateChangedAt: 1 })
      await collections.flowVersions.createIndex({ accountId: 1, flowId: 1, version: -1 })
      await collections.runs.createIndex({ accountId: 1, createdAt: -1 })
      await collections.runs.createIndex({ accountId: 1, flowId: 1, createdAt: -1 })
      await collections.runs.createIndex({ accountId: 1, flowId: 1, status: 1 })
      await collections.runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      await collections.runs.createIndex({ status: 1, createdAt: 1 })
      await collections.runSteps.createIndex({ accountId: 1, runId: 1, itemIndex: 1 })
      await collections.runSteps.createIndex({ runId: 1, name: 1 })
      await collections.runSteps.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      await collections.runItems.createIndex({ runId: 1, index: 1 })
      await collections.runItems.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      await collections.schedules.createIndex({ nextFireAt: 1 })
      await collections.mediaFiles.createIndex({ accountId: 1, filePath: 1 })
      await collections.oauthStates.createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 })
      return collections
    })
  }
  return cached
}
