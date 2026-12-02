import { Kafka, logLevel, type Consumer, type Producer } from 'kafkajs'
import { eventTriggerTypes, matchEvent, MAX_CHAIN_DEPTH, TRIGGER_LIST, type MediaEvent, type TriggerType } from '../dsl'
import { config } from '../shared/config'
import { getCollections, type AccountDoc, type FlowDoc, type RunDoc } from '../shared/mongo'
import { ensureAccount, eventRunId, flowsRevision, isFlowsActive, QuotaExceededError } from '../shared/runs'
import { retry } from '../shared/retry'
import { admit, snapshotOf, triggerContext } from './admission'
import { normalizeAuditEntry, parseAuditMessage } from './capture/audit-log'
import { queueFor } from './queues'

const deadLetterTopic = () => `${config.fileEventsTopic()}.dead-letter`

const EVENT_TRIGGER_TYPES = TRIGGER_LIST.filter((definition) => definition.events).map((definition) => definition.type)

const log = (message: string) => console.log(`[consumer] ${message}`)

type Cached<T> = { at: number; value: T; revision?: string }

const triggerCache = new Map<string, Cached<FlowDoc[]>>()
const activeCache = new Map<string, Cached<boolean>>()
const accountCache = new Map<string, Cached<AccountDoc>>()

function fresh<T>(entry: Cached<T> | undefined, ttl: number): T | undefined {
  return entry && Date.now() - entry.at < ttl ? entry.value : undefined
}

const CACHE_SWEEP_MS = 60_000

function sweepCaches(): void {
  const now = Date.now()
  for (const [cache, ttl] of [
    [triggerCache, config.triggerCacheMs()],
    [activeCache, config.flowsActiveCacheMs()],
    [accountCache, config.triggerCacheMs()],
  ] as const) {
    for (const [key, entry] of cache as Map<string, Cached<unknown>>) {
      if (now - entry.at >= ttl) cache.delete(key)
    }
  }
}

export function forgetAccount(accountId: string): void {
  triggerCache.delete(accountId)
  activeCache.delete(accountId)
  accountCache.delete(accountId)
}

function current<T>(entry: Cached<T> | undefined, ttl: number, revision: string): T | undefined {
  return entry && entry.revision === revision ? fresh(entry, ttl) : undefined
}

async function flowsActive(accountId: string, revision: string): Promise<boolean> {
  const cached = current(activeCache.get(accountId), config.flowsActiveCacheMs(), revision)
  if (cached !== undefined) return cached
  const active = await isFlowsActive(accountId)
  activeCache.set(accountId, { at: Date.now(), value: active, revision })
  return active
}

async function listeningFlows(accountId: string, revision: string): Promise<FlowDoc[]> {
  const cached = current(triggerCache.get(accountId), config.triggerCacheMs(), revision)
  if (cached) return cached
  const { flows } = await getCollections()
  const value = await flows.find({ accountId, enabled: true, state: 'enabled', 'trigger.type': { $in: EVENT_TRIGGER_TYPES } }).toArray()
  triggerCache.set(accountId, { at: Date.now(), value, revision })
  return value
}

async function accountFor(accountId: string): Promise<AccountDoc> {
  const cached = fresh(accountCache.get(accountId), config.triggerCacheMs())
  if (cached) return cached
  const value = await ensureAccount(accountId)
  accountCache.set(accountId, { at: Date.now(), value })
  return value
}

export function parseEvent(raw: string): MediaEvent | string {
  let event: MediaEvent
  try {
    event = JSON.parse(raw) as MediaEvent
  } catch {
    return 'not valid JSON'
  }
  if (!event || typeof event !== 'object') return 'not an object'
  if (typeof event.id !== 'string' || !event.id) return 'missing id'
  if (typeof event.accountId !== 'string' || !event.accountId) return 'missing accountId'
  if (typeof event.type !== 'string' || !event.type) return 'missing type'
  return event
}

async function recordSkipped(account: AccountDoc, flow: FlowDoc, runId: string, reason: string, depth: number): Promise<void> {
  const { runs } = await getCollections()
  const now = new Date()
  const run: RunDoc = {
    _id: runId,
    accountId: account._id,
    flowId: flow._id,
    flowName: flow.name,
    flowVersion: flow.version,
    source: flow.trigger.type,
    status: 'skipped',
    queue: queueFor('event', account._id),
    trigger: triggerContext(flow.trigger.type),
    itemCount: 0,
    depth,
    error: reason,
    activeMs: 0,
    batches: 0,
    createdAt: now,
    finishedAt: now,
    expiresAt: new Date(now.getTime() + config.runRetentionMs()),
  }
  await runs.insertOne(run).catch((error) => {
    if ((error as { code?: number }).code !== 11000) throw error
  })
}

export type HandleOutcome = { matched: number; started: number; skipped: number; matchErrors: string[] }

export async function handleEvent(event: MediaEvent, heartbeat: () => Promise<void> = async () => undefined): Promise<HandleOutcome> {
  const outcome: HandleOutcome = { matched: 0, started: 0, skipped: 0, matchErrors: [] }
  const revision = await flowsRevision(event.accountId)
  if (!(await flowsActive(event.accountId, revision))) return outcome
  const types = new Set<TriggerType>(eventTriggerTypes(event))
  const candidates = (await listeningFlows(event.accountId, revision)).filter((flow) => types.has(flow.trigger.type))
  if (candidates.length === 0) return outcome
  const depth = event.flow ? event.flow.depth + 1 : 0
  const account = await accountFor(event.accountId)
  for (const flow of candidates) {
    if (event.flow && !('acceptFlowEvents' in flow.trigger && flow.trigger.acceptFlowEvents)) continue
    let payload: Record<string, unknown> | null
    try {
      payload = matchEvent(flow.trigger, event)
    } catch (error) {
      outcome.matchErrors.push(`flow ${flow._id}: ${(error as Error).message}`)
      continue
    }
    if (!payload) continue
    outcome.matched += 1
    const runId = eventRunId(account._id, flow._id, event.id)
    if (depth > MAX_CHAIN_DEPTH) {
      await recordSkipped(account, flow, runId, `Flows can start other flows at most ${MAX_CHAIN_DEPTH} levels deep`, depth)
      outcome.skipped += 1
      continue
    }
    try {
      const result = await admit({
        account,
        flow: await snapshotOf(flow),
        source: flow.trigger.type,
        trigger: triggerContext(flow.trigger.type, { event: { id: event.id, type: event.type, occurredAt: event.occurredAt, actor: event.actor, flow: event.flow } }),
        items: [{ json: payload }],
        runId,
        depth,
      })
      if (result.outcome === 'skipped') outcome.skipped += 1
      else outcome.started += 1
      await heartbeat()
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        await recordSkipped(account, flow, runId, error.message, depth)
        outcome.skipped += 1
        continue
      }
      throw error
    }
  }
  return outcome
}

export type ConsumerHandle = { stop: () => Promise<void> }

export async function startConsumer(): Promise<ConsumerHandle> {
  await getCollections()
  const kafka = new Kafka({ clientId: 'dam-flows-engine', brokers: config.kafkaBrokers(), logLevel: logLevel.WARN })
  const admin = kafka.admin()
  await retry('kafka', () => admin.connect())
  const existing = await admin.listTopics()
  const missing = [
    { topic: config.fileEventsTopic(), numPartitions: 3 },
    { topic: deadLetterTopic(), numPartitions: 1 },
  ].filter((topic) => !existing.includes(topic.topic))
  if (missing.length) {
    await admin.createTopics({ topics: missing, waitForLeaders: true }).catch((error: Error) => {
      if (!/already exists/i.test(error.message) && !/TOPIC_ALREADY_EXISTS/.test(JSON.stringify(error))) throw error
    })
  }
  await admin.disconnect()
  const producer: Producer = kafka.producer()
  await retry('kafka-producer', () => producer.connect())
  const consumer: Consumer = kafka.consumer({ groupId: 'dam-flows-engine' })
  await retry('kafka-consumer', () => consumer.connect())
  const sweeper = setInterval(sweepCaches, CACHE_SWEEP_MS)
  sweeper.unref()
  await consumer.subscribe({ topic: config.fileEventsTopic(), fromBeginning: true })
  const auditTopic = config.auditTopic()
  if (auditTopic) await consumer.subscribe({ topic: auditTopic, fromBeginning: false })
  log(`consuming "${config.fileEventsTopic()}"${auditTopic ? ` and audit topic "${auditTopic}"` : ''}`)
  const deadLetter = (raw: string, reason: string) => producer.send({ topic: deadLetterTopic(), messages: [{ value: raw, headers: { reason: reason.slice(0, 900) } }] })
  const eventsOf = (topic: string, raw: string): { events: MediaEvent[] } | { reject: string } | { ignore: string } => {
    if (topic === auditTopic) {
      const parsed = parseAuditMessage(raw)
      if (parsed.skip) return parsed.skip === 'Invalid JSON' || parsed.skip === 'Missing id' ? { reject: parsed.skip } : { ignore: parsed.skip }
      try {
        return { events: normalizeAuditEntry(parsed.entry!) }
      } catch (error) {
        return { reject: `Audit entry could not be normalised: ${(error as Error).message}` }
      }
    }
    const event = parseEvent(raw)
    return typeof event === 'string' ? { reject: event } : { events: [event] }
  }
  await consumer.run({
    eachBatchAutoResolve: false,
    partitionsConsumedConcurrently: 3,
    eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
      for (const message of batch.messages) {
        if (!isRunning() || isStale()) break
        if (message.value) {
          const raw = message.value.toString()
          const decoded = eventsOf(batch.topic, raw)
          if ('reject' in decoded) {
            log(`dead-lettering a record from ${batch.topic}: ${decoded.reject}`)
            await deadLetter(raw, decoded.reject)
          } else if ('events' in decoded) {
            for (const event of decoded.events) {
              const outcome = await handleEvent(event, heartbeat)
              if (outcome.matchErrors.length) {
                log(`dead-lettering event ${event.id}: ${outcome.matchErrors.join('; ')}`)
                await deadLetter(raw, `match failed: ${outcome.matchErrors.join('; ')}`)
              }
              if (outcome.matched) log(`${event.accountId}: ${event.type} ${event.file?.filePath ?? ''} matched ${outcome.matched}, started ${outcome.started}, skipped ${outcome.skipped}`)
            }
          }
        }
        resolveOffset(message.offset)
        await heartbeat()
      }
      await commitOffsetsIfNecessary()
    },
  })
  return {
    stop: async () => {
      clearInterval(sweeper)
      await Promise.allSettled([consumer.disconnect(), producer.disconnect()])
    },
  }
}
