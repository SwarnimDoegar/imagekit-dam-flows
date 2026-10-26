import { Kafka, logLevel, type Producer } from 'kafkajs'
import { eventTriggerTypes, matchEvent, type MediaEvent } from '../dsl'
import { config } from '../shared/config'
import { getCollections } from '../shared/mongo'
import { retry } from '../shared/retry'
import { ensureAccount, eventRunId, QuotaExceededError, startRun } from '../shared/runs'

const deadLetterTopic = () => `${config.fileEventsTopic()}.dead-letter`

function parseEvent(raw: string): MediaEvent | string {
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

async function deadLetter(producer: Producer, raw: string, reason: string): Promise<void> {
  console.log(`[triggers] dead-lettering an event: ${reason}`)
  await producer.send({ topic: deadLetterTopic(), messages: [{ value: raw, headers: { reason } }] })
}

async function handle(event: MediaEvent): Promise<void> {
  const { flows } = await getCollections()
  const types = eventTriggerTypes(event)
  const candidates = await flows.find({ accountId: event.accountId, enabled: true, 'trigger.type': { $in: types } }).toArray()
  if (candidates.length === 0) {
    return
  }
  const account = await ensureAccount(event.accountId)
  for (const flow of candidates) {
    let payload: Record<string, unknown> | null
    try {
      payload = matchEvent(flow.trigger, event)
    } catch (error) {
      console.log(`[triggers] ${account._id}: flow "${flow.name}" (${flow._id}) could not check event ${event.id}: ${(error as Error).message}`)
      continue
    }
    if (!payload) {
      continue
    }
    try {
      const run = await startRun(account, flow, payload, flow.trigger.type, { runId: eventRunId(account._id, flow._id, event.id) })
      console.log(`[triggers] ${account._id}: ${event.type} ${event.file?.filePath ?? ''} started "${flow.name}" as ${run._id}`)
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        console.log(`[triggers] ${account._id}: ${error.message}`)
        continue
      }
      throw error
    }
  }
}

async function main() {
  await getCollections()
  const kafka = new Kafka({ clientId: 'flow-triggers', brokers: config.kafkaBrokers(), logLevel: logLevel.WARN })
  const admin = kafka.admin()
  await retry('kafka', () => admin.connect())
  const existing = await admin.listTopics()
  if (!existing.includes(config.fileEventsTopic())) {
    await admin.createTopics({ topics: [{ topic: config.fileEventsTopic(), numPartitions: 3 }], waitForLeaders: true })
  }
  if (!existing.includes(deadLetterTopic())) {
    await admin.createTopics({ topics: [{ topic: deadLetterTopic(), numPartitions: 1 }], waitForLeaders: true })
  }
  await admin.disconnect()
  const producer = kafka.producer()
  await retry('kafka-producer', () => producer.connect())
  const consumer = kafka.consumer({ groupId: 'flow-triggers' })
  await retry('kafka-consumer', () => consumer.connect())
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void Promise.allSettled([consumer.disconnect(), producer.disconnect()]).finally(() => process.exit(0))
    })
  }
  await consumer.subscribe({ topic: config.fileEventsTopic(), fromBeginning: true })
  console.log(`[triggers] consuming "${config.fileEventsTopic()}"`)
  await consumer.run({
    eachMessage: async ({ message }) => {
      if (!message.value) {
        return
      }
      const raw = message.value.toString()
      const event = parseEvent(raw)
      if (typeof event === 'string') {
        await deadLetter(producer, raw, event)
        return
      }
      await handle(event)
    },
  })
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
