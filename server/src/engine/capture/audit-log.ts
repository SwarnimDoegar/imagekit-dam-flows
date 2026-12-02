import { fileKindOf, folderOf, type FileChange, type MediaEvent, type MediaFile } from '../../dsl/flow'

export type AuditEntry = Record<string, unknown> & { clientNumber: string; operation: string }
export type AuditParseResult = { entry: AuditEntry; skip?: never } | { skip: string; entry?: never }
type Shape = Record<string, unknown>

const object = (value: unknown): Shape => value && typeof value === 'object' && !Array.isArray(value) ? value as Shape : {}
const string = (value: unknown): string => value === undefined || value === null ? '' : String(value)

function extended(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(extended)
  if (!value || typeof value !== 'object') return value
  const record = value as Shape
  if ('$oid' in record) return string(record.$oid)
  if ('$numberLong' in record) return Number(record.$numberLong)
  if ('$date' in record) {
    const raw = extended(record.$date)
    const date = new Date(typeof raw === 'number' ? raw : string(raw))
    return Number.isFinite(date.getTime()) ? date.toISOString() : raw
  }
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, extended(item)]))
}

export function parseAuditMessage(raw: string): AuditParseResult {
  let parsed: Shape
  try { parsed = object(extended(JSON.parse(raw))) } catch { return { skip: 'Invalid JSON' } }
  if (parsed.pushToFlows === false) return { skip: 'Flows disabled for entry' }
  if (parsed.operation === 'dummy' || parsed.operation === 'keepalive' || parsed.operation === 'keep-alive') return { skip: 'Keep-alive entry' }
  if (!parsed.clientNumber) return { skip: 'Missing clientNumber' }
  if (!parsed.operation) return { skip: 'Missing operation' }
  if (!parsed.id && !parsed._id) return { skip: 'Missing id' }
  return { entry: parsed as AuditEntry }
}

function metadata(value: unknown): Shape {
  if (Array.isArray(value)) return Object.fromEntries(value.map((item) => [string(object(item).key), object(item).value]))
  return object(value)
}

function changed(changes: Record<string, FileChange>, field: string, before: unknown, after: unknown): boolean {
  if (JSON.stringify(before) === JSON.stringify(after)) return false
  changes[field] = { before, after }
  return true
}

export function normalizeAuditEntry(entry: AuditEntry): MediaEvent[] {
  const op = entry.operation
  const details = object(entry.details)
  const info = object(details.info)
  const prev = details.prevState
  const next = details.newState
  const before = object(prev)
  const after = object(next)
  const changes: Record<string, FileChange> = {}
  const path = string(entry.path || info.movedTo && object(info.movedTo).path || after.filePath || after.path)
  const movedTo = object(info.movedTo)
  const finalPath = string(movedTo.path || movedTo.filePath || path)
  const name = string(after.name || entry.name || finalPath.split('/').pop())
  const timestamp = entry.timestamp ?? entry.createdAt ?? new Date().toISOString()
  const occurredAt = new Date(typeof timestamp === 'number' ? timestamp : string(timestamp)).toISOString()
  const file: MediaFile = {
    fileId: string(movedTo.id || movedTo.fileId || entry.entityId), name, filePath: finalPath,
    folder: folderOf(finalPath), url: string(after.url), fileType: fileKindOf(name),
    tags: Array.isArray(after.tags) ? after.tags.map(String) : Array.isArray(next) && op.includes('tags') && !op.includes('ai_tags') ? next.map(String) : [],
    customMetadata: metadata(after.customMetadata), createdAt: occurredAt, updatedAt: occurredAt,
  }
  const event: MediaEvent = {
    id: string(entry.id || entry._id), type: '', accountId: string(entry.clientNumber), occurredAt, file,
    changes, data: { operation: op, info, entityId: entry.entityId, requestBody: entry.requestBody },
    actor: entry.userId ? { kind: 'user', id: string(entry.userId), name: string(entry.userName) || undefined } : entry.publicApiKey ? { kind: 'apiKey', id: string(entry.publicApiKey) } : { kind: 'system' },
    flow: entry.flowId || entry.flowRunId ? { flowId: string(entry.flowId), runId: string(entry.flowRunId), depth: Number(entry.flowDepth ?? 0) } : undefined,
  }
  const emit = (type: string): MediaEvent[] => [{ ...event, id: `${event.id}:${type}`, type }]
  if (op === 'file.create' || op === 'file.upload') return emit('file.created')
  if (op === 'file.create_version') {
    const reason = string(info.reason).toLowerCase()
    if (reason === 'copy') return emit('file.created')
    if (reason === 'move') { changed(changes, 'filePath', path, finalPath); return emit('file.moved') }
    if (reason === 'restore') return emit('file.version.restored')
    return emit('file.version.created')
  }
  if (op === 'file.delete_by_move' || op === 'file.move') {
    changed(changes, 'filePath', path, finalPath)
    return emit('file.moved')
  }
  if (op === 'file.delete') return emit('file.deleted')
  if (op === 'file.rename') {
    changed(changes, 'name', prev, next)
    if (path) changed(changes, 'filePath', path.replace(/[^/]+$/, string(prev)), path)
    return emit('file.renamed')
  }
  if (op === 'file.add_tags' || op === 'file.remove_tags') {
    if (!changed(changes, 'tags', prev, next)) return []
    file.tags = Array.isArray(next) ? next.map(String) : []
    return emit('file.tags.changed')
  }
  if (op === 'file.add_ai_tags' || op === 'file.remove_ai_tags') {
    const oldTags = Array.isArray(prev) ? prev : before.AITags ?? before.aiTags ?? prev
    const newTags = Array.isArray(next) ? next : after.AITags ?? after.aiTags ?? next
    if (!changed(changes, 'AITags', oldTags, newTags)) return []
    return emit('file.aiTags.changed')
  }
  if (op === 'file.update' || op === 'file.apply_extension') {
    if ('customMetadata' in before || 'customMetadata' in after) changed(changes, 'customMetadata', metadata(before.customMetadata), metadata(after.customMetadata))
    if ('description' in before || 'description' in after) changed(changes, 'description', before.description, after.description)
    if ('AITags' in before || 'AITags' in after) changed(changes, 'AITags', before.AITags, after.AITags)
    if ('tags' in before || 'tags' in after) changed(changes, 'tags', before.tags, after.tags)
    if (op === 'file.apply_extension') return string(info.status).toLowerCase() === 'failed' ? [] : emit('file.extension.completed')
    return Object.keys(changes).map((field) => {
      const type = field === 'customMetadata' ? 'file.customMetadata.changed' : field === 'description' ? 'file.description.changed' : field === 'AITags' ? 'file.aiTags.changed' : 'file.tags.changed'
      return { ...event, id: `${event.id}:${type}`, type, changes: { [field]: changes[field] } }
    })
  }
  if (op === 'file.change_publish_status') {
    changed(changes, 'isPublished', before.isPublished ?? prev, after.isPublished ?? next ?? info.publish)
    return emit('file.publishStatus.changed')
  }
  if (op === 'file.version_restore') return emit('file.version.restored')
  if (op === 'file.version_delete') return emit('file.version.deleted')
  if (op === 'change_access_control' || op.endsWith('.change_access_control')) return emit(op.includes('folder') || entry.entityType === 'folder' ? 'folder.access.changed' : 'file.access.changed')
  if (op.startsWith('media-collection.') || op.startsWith('collection.')) {
    const action = op.split('.').pop()
    const type = action === 'rename' ? 'collection.renamed' : action === 'delete' ? 'collection.deleted' : action?.includes('remove') ? 'collection.assets.removed' : action?.includes('add') || action === 'manage_assets' ? 'collection.assets.added' : ''
    return type ? emit(type) : []
  }
  if (op.startsWith('folder.')) {
    const action = op.split('.')[1]
    const type = ({ create: 'folder.created', rename: 'folder.renamed', move: 'folder.moved', delete_by_move: 'folder.moved', delete: 'folder.deleted', update: 'folder.updated', copy: 'folder.copied' } as Record<string, string>)[action]
    if (action === 'rename') {
      changed(changes, 'name', prev, next)
      if (path) changed(changes, 'filePath', path.replace(/[^/]+$/, string(prev)), path)
      file.name = string(next)
    }
    if (action === 'move' || action === 'delete_by_move') changed(changes, 'filePath', path, finalPath)
    if (action === 'update') {
      if ('customMetadata' in before || 'customMetadata' in after) changed(changes, 'customMetadata', metadata(before.customMetadata), metadata(after.customMetadata))
      if (!Object.keys(changes).length && JSON.stringify(prev) === JSON.stringify(next)) return []
    }
    return type ? emit(type) : []
  }
  return []
}
