const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback
  if (value === undefined) {
    throw new Error(`Missing environment variable ${name}`)
  }
  return value
}

const secret = (name: string, developmentFallback: string): string => {
  const value = process.env[name]
  if (value) return value
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`Missing secret ${name}`)
  }
  return developmentFallback
}

const integer = (name: string, fallback: number, min = 0): number => {
  const value = Number(env(name, String(fallback)))
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}`)
  }
  return value
}

export type PlanTier = 'free' | 'lite' | 'pro' | 'enterprise'

const ENGINE_ROLES = ['all', 'api', 'workflows', 'activities'] as const

export type EngineRole = (typeof ENGINE_ROLES)[number]

export const PLAN_WEIGHTS: Record<PlanTier, number> = { free: 1, lite: 10, pro: 100, enterprise: 500 }

export type Plan = { tier: PlanTier; weight: number; runsPerHour: number; activeTimeMs: number }

const HOUR = 3_600_000
const DAY = 24 * HOUR

export const config = {
  mongoUrl: () => env('MONGO_URL', 'mongodb://localhost:27017/flows'),
  mediaDb: () => env('MEDIA_DB', 'media'),
  redisUrl: () => env('REDIS_URL', 'redis://localhost:6379'),
  kafkaBrokers: () => env('KAFKA_BROKERS', 'localhost:9092').split(','),
  fileEventsTopic: () => env('FILE_EVENTS_TOPIC', 'dam-flows.file-events'),
  auditTopic: () => process.env.AUDIT_TOPIC?.trim() || undefined,
  temporalAddress: () => env('TEMPORAL_ADDRESS', 'localhost:7233'),
  temporalNamespace: () => env('TEMPORAL_NAMESPACE', 'flows'),
  awsEndpoint: () => env('AWS_ENDPOINT_URL', 'http://localhost:4566'),
  awsRegion: () => env('AWS_REGION', 'us-east-1'),
  kmsKeyId: () => env('KMS_KEY_ID', 'alias/flows-connections'),
  filesBucket: () => env('FILES_BUCKET', 'flows-files'),
  serviceToken: () => secret('SERVICE_TOKEN', 'local-service-token'),
  adminToken: () => secret('ADMIN_TOKEN', 'local-admin-token'),
  mediaApiUrl: () => env('MEDIA_API_URL', 'http://localhost:3100'),
  publicApiUrl: () => env('PUBLIC_API_URL', 'http://localhost:8080'),
  egressProxy: () => process.env.EGRESS_PROXY,
  port: (fallback: string) => Number(env('PORT', fallback)),
  engineRole: (): EngineRole => {
    const role = env('ENGINE_ROLE', 'all')
    const known = ENGINE_ROLES.find((candidate) => candidate === role)
    if (!known) throw new Error(`ENGINE_ROLE must be one of ${ENGINE_ROLES.join(', ')}`)
    return known
  },

  defaultPlan: (): Plan => {
    const tier = env('DEFAULT_PLAN_TIER', 'free') as PlanTier
    if (!(tier in PLAN_WEIGHTS)) throw new Error(`DEFAULT_PLAN_TIER must be one of ${Object.keys(PLAN_WEIGHTS).join(', ')}`)
    return { tier, weight: PLAN_WEIGHTS[tier], runsPerHour: integer('DEFAULT_RUNS_PER_HOUR', 500), activeTimeMs: integer('DEFAULT_ACTIVE_TIME_MS', 4 * HOUR, 1000) }
  },

  shards: () => ({
    event: integer('EVENT_SHARDS', 1, 1),
    ondemand: integer('ONDEMAND_SHARDS', 1, 1),
    background: integer('BACKGROUND_SHARDS', 1, 1),
  }),
  slots: () => ({
    event: { activities: integer('EVENT_ACTIVITY_SLOTS', 100, 1), workflows: integer('EVENT_WORKFLOW_SLOTS', 40, 1) },
    ondemand: { activities: integer('ONDEMAND_ACTIVITY_SLOTS', 20, 1), workflows: integer('ONDEMAND_WORKFLOW_SLOTS', 10, 1) },
    background: { activities: integer('BACKGROUND_ACTIVITY_SLOTS', 10, 1), workflows: integer('BACKGROUND_WORKFLOW_SLOTS', 5, 1) },
  }),
  pollers: () => {
    const minimum = integer('POLLERS_MIN', 1, 1)
    const maximum = integer('POLLERS_MAX', 100, minimum)
    const initial = integer('POLLERS_INITIAL', Math.min(Math.max(5, minimum), maximum), minimum)
    if (initial > maximum) throw new Error('POLLERS_INITIAL must not be more than POLLERS_MAX')
    return { minimum, initial, maximum }
  },
  eagerActivityReservations: () => integer('EAGER_ACTIVITY_RESERVATIONS', 3, 0),
  eagerWorkflowStart: () => env('EAGER_WORKFLOW_START', 'true') !== 'false',
  pollQueues: (): string[] | undefined => {
    const raw = process.env.POLL_QUEUES?.trim()
    return raw ? raw.split(',').map((name) => name.trim()).filter(Boolean) : undefined
  },

  batchSize: () => integer('BATCH_SIZE', 20, 1),
  transferBatchSize: () => integer('TRANSFER_BATCH_SIZE', 5, 1),
  maxBatchesInFlight: () => integer('MAX_BATCHES_IN_FLIGHT', 50, 1),
  continueAfterBatches: () => integer('CONTINUE_AFTER_BATCHES', 1000, 1),
  maxItemsPerRun: () => integer('MAX_ITEMS_PER_RUN', 1000, 1),

  schedulePollMs: () => integer('SCHEDULE_POLL_MS', 5000, 100),
  scheduleLeaseMs: () => integer('SCHEDULE_LEASE_MS', 60_000, 1000),
  minScheduleIntervalMinutes: () => integer('MIN_SCHEDULE_INTERVAL_MINUTES', 5, 1),
  triggerCacheMs: () => integer('TRIGGER_CACHE_MS', 30_000, 100),
  flowsActiveCacheMs: () => integer('FLOWS_ACTIVE_CACHE_MS', 30_000, 100),

  runRetentionMs: () => integer('RUN_RETENTION_MS', 30 * DAY, 1000),
  archiveAfterMs: () => integer('ARCHIVE_AFTER_MS', 30 * DAY, 1000),
  deleteAfterMs: () => integer('DELETE_AFTER_MS', 180 * DAY, 1000),
  sweepIntervalMs: () => integer('SWEEP_INTERVAL_MS', DAY, 1000),
  refreshMarginMs: () => integer('REFRESH_MARGIN_MS', 15 * 60_000, 1000),
  buckets: () => ({
    connectionRps: integer('BUCKET_CONNECTION_RPS', 20, 1),
    pieceRps: integer('BUCKET_PIECE_RPS', 200, 1),
    imagekitRps: integer('BUCKET_IMAGEKIT_RPS', 100, 1),
    inlineWaitMs: integer('BUCKET_INLINE_WAIT_MS', 2000, 0),
  }),
}
