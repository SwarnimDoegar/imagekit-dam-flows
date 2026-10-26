import { randomBytes, randomUUID } from 'node:crypto'
import Fastify, { FastifyReply, FastifyRequest } from 'fastify'
import { Kafka, logLevel, Partitioners } from 'kafkajs'
import { config } from '../shared/config'
import { fileKindOf, folderOf, IMAGEKIT_EVENTS, MAX_SEARCH_RESULTS, type FileChange, type MediaEvent, type MediaFile, type SearchQuery } from '../dsl'
import { matchesQuery } from '../shared/media'
import { getCollections, MediaFileDoc } from '../shared/mongo'
import { retry } from '../shared/retry'

const app = Fastify({ logger: { level: 'info' } })
const kafka = new Kafka({ clientId: 'media-sim', brokers: config.kafkaBrokers(), logLevel: logLevel.WARN })
const producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner })

declare module 'fastify' {
  interface FastifyRequest {
    accountId: string
  }
}

const publicFile = ({ _id: _ignored, accountId: _account, ...file }: MediaFileDoc): MediaFile => file

async function publish(accountId: string, type: string, file?: MediaFile, changes?: Record<string, FileChange>, data?: unknown): Promise<MediaEvent> {
  const event: MediaEvent = { id: randomUUID(), type, accountId, occurredAt: new Date().toISOString(), file, changes, data }
  await producer.send({ topic: config.fileEventsTopic(), messages: [{ key: accountId, value: JSON.stringify(event) }] })
  return event
}

function normalizePath(filePath: string): string {
  return `/${filePath.replace(/^\/+/, '')}`.replace(/\/{2,}/g, '/')
}

function cleanTags(value: unknown): string[] {
  return Array.isArray(value) ? Array.from(new Set(value.map((tag) => String(tag).trim()).filter(Boolean))).slice(0, 50) : []
}

async function requireService(request: FastifyRequest, reply: FastifyReply) {
  const accountId = request.headers['x-ik-account-id']
  if (request.headers.authorization !== `Bearer ${config.serviceToken()}` || typeof accountId !== 'string' || !accountId) {
    return reply.code(401).send({ error: 'Service token and x-ik-account-id are required' })
  }
  request.accountId = accountId
}

app.get('/health', async () => ({ ok: true }))

app.register(async (scoped) => {
  scoped.addHook('preHandler', requireService)

  scoped.get<{ Querystring: { folder?: string } }>('/v1/files', async (request) => {
    const { mediaFiles } = await getCollections()
    const files = await mediaFiles.find({ accountId: request.accountId }).sort({ createdAt: -1 }).limit(200).toArray()
    return files.map(publicFile).filter((file) => !request.query.folder || file.filePath.startsWith(request.query.folder))
  })

  scoped.get<{ Params: { id: string } }>('/v1/files/:id', async (request, reply) => {
    const { mediaFiles } = await getCollections()
    const file = await mediaFiles.findOne({ _id: request.params.id, accountId: request.accountId })
    return file ? publicFile(file) : reply.code(404).send({ error: 'Not found' })
  })

  scoped.post('/v1/files', async (request, reply) => {
    const body = (request.body ?? {}) as { url?: string; filePath?: string; mime?: string; tags?: unknown; customMetadata?: Record<string, unknown> }
    if (!body.url || !body.filePath) {
      return reply.code(400).send({ error: 'url and filePath are required' })
    }
    const now = new Date().toISOString()
    const filePath = normalizePath(body.filePath)
    const name = filePath.split('/').pop() ?? filePath
    const fileId = randomBytes(12).toString('hex')
    const doc: MediaFileDoc = {
      _id: fileId,
      accountId: request.accountId,
      fileId,
      name,
      filePath,
      folder: folderOf(filePath),
      url: body.url,
      fileType: fileKindOf(name, body.mime),
      mime: body.mime,
      tags: cleanTags(body.tags),
      customMetadata: body.customMetadata && typeof body.customMetadata === 'object' ? body.customMetadata : {},
      createdAt: now,
      updatedAt: now,
    }
    const { mediaFiles } = await getCollections()
    await mediaFiles.insertOne(doc)
    await publish(request.accountId, 'file.created', publicFile(doc))
    return reply.code(201).send(publicFile(doc))
  })

  scoped.patch<{ Params: { id: string } }>('/v1/files/:id', async (request, reply) => {
    const body = (request.body ?? {}) as { tags?: unknown; customMetadata?: Record<string, unknown>; filePath?: string }
    const { mediaFiles } = await getCollections()
    const before = await mediaFiles.findOne({ _id: request.params.id, accountId: request.accountId })
    if (!before) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const next: Partial<MediaFileDoc> = {}
    const changes: Record<string, FileChange> = {}
    if (body.tags !== undefined) {
      const tags = cleanTags(body.tags)
      if (JSON.stringify(tags) !== JSON.stringify(before.tags)) {
        next.tags = tags
        changes.tags = { before: before.tags, after: tags }
      }
    }
    if (body.customMetadata !== undefined && typeof body.customMetadata === 'object') {
      const merged = Object.fromEntries(Object.entries({ ...before.customMetadata, ...body.customMetadata }).filter(([, value]) => value !== null && value !== ''))
      if (JSON.stringify(merged) !== JSON.stringify(before.customMetadata)) {
        next.customMetadata = merged
        changes.customMetadata = { before: before.customMetadata, after: merged }
      }
    }
    if (body.filePath) {
      const filePath = normalizePath(body.filePath)
      if (filePath !== before.filePath) {
        next.filePath = filePath
        next.folder = folderOf(filePath)
        next.name = filePath.split('/').pop() ?? filePath
        changes.filePath = { before: before.filePath, after: filePath }
      }
    }
    if (Object.keys(changes).length === 0) {
      return publicFile(before)
    }
    next.updatedAt = new Date().toISOString()
    const after = { ...before, ...next }
    await mediaFiles.replaceOne({ _id: before._id }, after)
    await publish(request.accountId, 'file.updated', publicFile(after), changes)
    return publicFile(after)
  })

  scoped.delete<{ Params: { id: string } }>('/v1/files/:id', async (request, reply) => {
    const { mediaFiles } = await getCollections()
    const file = await mediaFiles.findOneAndDelete({ _id: request.params.id, accountId: request.accountId })
    if (!file) {
      return reply.code(404).send({ error: 'Not found' })
    }
    await publish(request.accountId, 'file.deleted', publicFile(file))
    return { deleted: true }
  })

  scoped.post('/v1/events', async (request, reply) => {
    const body = (request.body ?? {}) as { type?: string; fileId?: string; data?: unknown }
    const eventTypes = IMAGEKIT_EVENTS.map((option) => option.value)
    if (!body.type || !eventTypes.includes(body.type)) {
      return reply.code(400).send({ error: `type must be one of ${eventTypes.join(', ')}` })
    }
    const { mediaFiles } = await getCollections()
    const file = body.fileId ? await mediaFiles.findOne({ _id: body.fileId, accountId: request.accountId }) : null
    const event = await publish(request.accountId, body.type, file ? publicFile(file) : undefined, undefined, body.data ?? {})
    return reply.code(202).send(event)
  })

  scoped.post('/internal/search', async (request) => {
    const body = (request.body ?? {}) as { query?: SearchQuery; limit?: number }
    const limit = Math.min(Math.max(Number(body.limit) || 50, 1), MAX_SEARCH_RESULTS)
    const { mediaFiles } = await getCollections()
    const all = (await mediaFiles.find({ accountId: request.accountId }).sort({ createdAt: -1 }).toArray()).map(publicFile)
    const matched = all.filter((file) => matchesQuery(file, body.query ?? {}))
    return { files: matched.slice(0, limit), total: matched.length }
  })
})

async function main() {
  await getCollections()
  await retry('kafka-producer', () => producer.connect())
  await app.listen({ host: '0.0.0.0', port: config.port('3100') })
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
