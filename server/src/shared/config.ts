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

export const config = {
  mongoUrl: () => env('MONGO_URL', 'mongodb://localhost:27017/flows'),
  mediaDb: () => env('MEDIA_DB', 'media'),
  redisUrl: () => env('REDIS_URL', 'redis://localhost:6379'),
  kafkaBrokers: () => env('KAFKA_BROKERS', 'localhost:9092').split(','),
  fileEventsTopic: () => env('FILE_EVENTS_TOPIC', 'dam-flows.file-events'),
  temporalAddress: () => env('TEMPORAL_ADDRESS', 'localhost:7233'),
  temporalNamespace: () => env('TEMPORAL_NAMESPACE', 'flows'),
  flowsTaskQueue: () => env('FLOWS_TASK_QUEUE', 'flows'),
  awsEndpoint: () => env('AWS_ENDPOINT_URL', 'http://localhost:4566'),
  awsRegion: () => env('AWS_REGION', 'us-east-1'),
  kmsKeyId: () => env('KMS_KEY_ID', 'alias/flows-connections'),
  filesBucket: () => env('FILES_BUCKET', 'flows-files'),
  serviceToken: () => secret('SERVICE_TOKEN', 'local-service-token'),
  adminToken: () => secret('ADMIN_TOKEN', 'local-admin-token'),
  mediaApiUrl: () => env('MEDIA_API_URL', 'http://localhost:3100'),
  publicApiUrl: () => env('PUBLIC_API_URL', 'http://localhost:8080'),
  defaultPlan: () => ({ runsPerHour: Number(env('DEFAULT_RUNS_PER_HOUR', '500')), maxSteps: Number(env('DEFAULT_MAX_STEPS', '50')) }),
  egressProxy: () => process.env.EGRESS_PROXY,
  port: (fallback: string) => Number(env('PORT', fallback)),
}
