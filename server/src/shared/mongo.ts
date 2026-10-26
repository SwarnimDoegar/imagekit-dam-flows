import { Collection, Db, MongoClient } from 'mongodb'
import { config } from './config'
import type { MediaFile, Step, TriggerConfig, TriggerType } from '../dsl'
import type { EncryptedEnvelope } from './run-types'
import { retry } from './retry'

export type Plan = { runsPerHour: number; maxSteps: number }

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

export type FlowDoc = {
  _id: string
  accountId: string
  name: string
  enabled: boolean
  version: number
  trigger: TriggerConfig
  steps: Step[]
  layout?: NodeLayout
  createdBy?: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}

export type RunStepDoc = { name: string; status: 'succeeded' | 'failed'; output?: unknown; error?: string; finishedAt: Date }

export type RunSource = TriggerType

export type RunDoc = {
  _id: string
  accountId: string
  flowId: string
  flowName: string
  flowVersion: number
  source: RunSource
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  trigger: unknown
  steps: RunStepDoc[]
  startedBy?: string
  parentRunId?: string
  error?: string
  createdAt: Date
  finishedAt?: Date
}

export type MediaFileDoc = MediaFile & { _id: string; accountId: string }

export type OAuthStateDoc = { _id: string; accountId: string; userId?: string; piece: string; method: string; name: string; props: Record<string, unknown>; codeVerifier?: string; createdAt: Date }

export type Collections = {
  db: Db
  accounts: Collection<AccountDoc>
  connections: Collection<ConnectionDoc>
  flows: Collection<FlowDoc>
  runs: Collection<RunDoc>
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
        runs: db.collection<RunDoc>('runs'),
        mediaFiles: client.db(config.mediaDb()).collection<MediaFileDoc>('files'),
        oauthStates: db.collection<OAuthStateDoc>('oauth_states'),
      }
      await collections.connections.createIndex({ accountId: 1, name: 1 }, { unique: true })
      await collections.flows.createIndex({ accountId: 1, 'trigger.type': 1, enabled: 1 })
      await collections.runs.createIndex({ accountId: 1, createdAt: -1 })
      await collections.runs.createIndex({ accountId: 1, flowId: 1, createdAt: -1 })
      await collections.mediaFiles.createIndex({ accountId: 1, filePath: 1 })
      await collections.oauthStates.createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 })
      return collections
    })
  }
  return cached
}
