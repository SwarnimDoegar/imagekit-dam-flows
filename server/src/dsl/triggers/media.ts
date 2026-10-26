import { compareValues } from '../conditions'
import { EXAMPLE_FILE, FILE_KINDS, fileKindOf, folderOf, IMAGEKIT_EVENTS, inFolder } from '../flow'
import type { MediaEvent, MediaFile, TestSetup } from '../flow'
import { lookupPath } from '../paths'
import { defineTrigger } from './define'

const inFolderText = (folder?: string) => (folder ? ` in ${folder}` : '')

const sampleFile = (test: TestSetup): MediaFile => test.files[0] ?? EXAMPLE_FILE

const now = () => new Date().toISOString()

const base = (event: MediaEvent) => ({ event: event.type, occurredAt: event.occurredAt, file: event.file })

const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])

function metadataDiff(before: unknown, after: unknown): Record<string, { before: unknown; after: unknown }> {
  const previous = (before && typeof before === 'object' ? before : {}) as Record<string, unknown>
  const next = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>
  const diff: Record<string, { before: unknown; after: unknown }> = {}
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
      diff[key] = { before: previous[key], after: next[key] }
    }
  }
  return diff
}

const folderField = (label: string, help?: string, placeholder = 'Any folder') => ({ type: 'folder' as const, label, help, placeholder })

const mediaTest = { testData: 'files' as const, usesFiles: true, runLabel: 'Test run', runHint: 'Run once now with the test data shown on the trigger' }

export const fileUploaded = defineTrigger({
  type: 'file.uploaded',
  title: 'File uploaded',
  description: 'A new file is added to the Media Library.',
  group: 'Media Library',
  fields: {
    folder: folderField('Only files in this folder', 'Leave empty for any folder. Subfolders count too.', '/products/'),
    fileKinds: { type: 'multiSelect', label: 'Only these file types', help: 'Leave all unticked for every type.', options: FILE_KINDS },
  },
  defaults: () => ({ type: 'file.uploaded', fileKinds: [] }),
  summary: (trigger) => {
    const kinds = trigger.fileKinds?.length ? FILE_KINDS.filter((kind) => trigger.fileKinds!.includes(kind.value)).map((kind) => kind.label.toLowerCase()).join(', ') : 'files'
    return `New ${kinds}${inFolderText(trigger.folder)}`
  },
  sample: (_trigger, test) => ({ event: 'file.created', occurredAt: now(), file: sampleFile(test) }),
  ...mediaTest,
  events: {
    listensTo: (event) => event.type === 'file.created',
    match: (trigger, event) => {
      const file = event.file
      if (event.type !== 'file.created' || !file || !inFolder(file.filePath, trigger.folder)) return null
      if (trigger.fileKinds?.length && !trigger.fileKinds.includes(file.fileType ?? fileKindOf(file.name, file.mime))) return null
      return base(event)
    },
  },
})

export const fileMoved = defineTrigger({
  type: 'file.moved',
  title: 'File moved',
  description: 'A file is moved into another folder.',
  group: 'Media Library',
  fields: { folder: folderField('Only when moved into this folder', 'Leave empty to run for any move.', '/archive/') },
  defaults: () => ({ type: 'file.moved' }),
  summary: (trigger) => (trigger.folder ? `Moved into ${trigger.folder}` : 'Moved to any folder'),
  sample: (_trigger, test) => {
    const file = sampleFile(test)
    return { event: 'file.updated', occurredAt: now(), file, movedFrom: '/uploads/', movedTo: file.folder }
  },
  ...mediaTest,
  events: {
    listensTo: (event) => event.type === 'file.updated' && Boolean(event.changes?.filePath),
    match: (trigger, event) => {
      const change = event.changes?.filePath
      if (event.type !== 'file.updated' || !event.file || !change) return null
      const from = folderOf(String(change.before ?? ''))
      const to = folderOf(String(change.after ?? ''))
      if (from === to || !inFolder(String(change.after), trigger.folder)) return null
      return { ...base(event), movedFrom: from, movedTo: to }
    },
  },
})

export const tagsChanged = defineTrigger({
  type: 'tags.changed',
  title: 'Tags changed',
  description: 'A tag is added to or removed from a file.',
  group: 'Media Library',
  fields: {
    change: {
      type: 'select',
      label: 'Run when a tag is',
      default: 'any',
      options: [
        { value: 'added', label: 'Added' },
        { value: 'removed', label: 'Removed' },
        { value: 'any', label: 'Added or removed' },
      ],
    },
    tag: { type: 'text', label: 'Only this tag', help: 'Leave empty for any tag.', placeholder: 'sale', max: 100 },
    folder: folderField('Only files in this folder'),
  },
  defaults: () => ({ type: 'tags.changed', change: 'added' }),
  summary: (trigger) => {
    const what = trigger.tag ? `"${trigger.tag}"` : 'any tag'
    const how = trigger.change === 'added' ? 'added' : trigger.change === 'removed' ? 'removed' : 'added or removed'
    return `${what} ${how}${inFolderText(trigger.folder)}`
  },
  sample: (trigger, test) => ({ event: 'file.updated', occurredAt: now(), file: sampleFile(test), tagsAdded: trigger.tag ? [trigger.tag] : ['sale'], tagsRemoved: [] }),
  ...mediaTest,
  events: {
    listensTo: (event) => event.type === 'file.updated' && Boolean(event.changes?.tags),
    match: (trigger, event) => {
      const change = event.changes?.tags
      if (event.type !== 'file.updated' || !event.file || !change || !inFolder(event.file.filePath, trigger.folder)) return null
      const before = asStrings(change.before)
      const after = asStrings(change.after)
      const added = after.filter((tag) => !before.includes(tag))
      const removed = before.filter((tag) => !after.includes(tag))
      const relevant = trigger.change === 'added' ? added : trigger.change === 'removed' ? removed : [...added, ...removed]
      if (relevant.length === 0 || (trigger.tag && !relevant.includes(trigger.tag))) return null
      return { ...base(event), tagsAdded: added, tagsRemoved: removed }
    },
  },
})

export const metadataChanged = defineTrigger({
  type: 'metadata.changed',
  title: 'Custom metadata changed',
  description: 'A custom metadata field on a file gets a new value.',
  group: 'Media Library',
  fields: {
    field: { type: 'text', label: 'Custom metadata field', help: 'Leave empty for any field.', placeholder: 'status', max: 100 },
    value: { type: 'text', label: 'Only when it changes to', help: 'Leave empty for any new value.', placeholder: 'approved', max: 200 },
    folder: folderField('Only files in this folder'),
  },
  defaults: () => ({ type: 'metadata.changed' }),
  summary: (trigger) => (trigger.field ? `"${trigger.field}" changes${trigger.value ? ` to "${trigger.value}"` : ''}` : 'Any field changes'),
  sample: (trigger, test) => {
    const file = sampleFile(test)
    const field = trigger.field || 'status'
    return { event: 'file.updated', occurredAt: now(), file, changedFields: { [field]: { before: 'review', after: trigger.value || file.customMetadata[field] || 'approved' } } }
  },
  ...mediaTest,
  events: {
    listensTo: (event) => event.type === 'file.updated' && Boolean(event.changes?.customMetadata),
    match: (trigger, event) => {
      const change = event.changes?.customMetadata
      if (event.type !== 'file.updated' || !event.file || !change || !inFolder(event.file.filePath, trigger.folder)) return null
      const changedFields = metadataDiff(change.before, change.after)
      if (Object.keys(changedFields).length === 0) return null
      if (trigger.field) {
        if (!changedFields[trigger.field]) return null
        if (trigger.value !== undefined && trigger.value !== '' && String(changedFields[trigger.field].after) !== trigger.value) return null
      }
      return { ...base(event), changedFields }
    },
  },
})

export const imagekitEvent = defineTrigger({
  type: 'imagekit.event',
  title: 'ImageKit event',
  description: 'Any ImageKit event, such as a video being ready.',
  group: 'Other',
  fields: {
    events: { type: 'multiSelect', label: 'Events', options: IMAGEKIT_EVENTS, min: 1, message: 'Choose at least one ImageKit event' },
    filter: {
      type: 'eventFilter',
      label: 'Only when (optional)',
      paths: [
        { value: 'file.filePath', label: 'File path' },
        { value: 'file.name', label: 'File name' },
        { value: 'file.fileType', label: 'File type' },
        { value: 'file.tags', label: 'File tags' },
        { value: 'data.status', label: 'Event data: status' },
      ],
    },
  },
  defaults: () => ({ type: 'imagekit.event', events: ['video.transformation.ready'] }),
  summary: (trigger) => (trigger.events.length === 1 ? (IMAGEKIT_EVENTS.find((option) => option.value === trigger.events[0])?.label ?? trigger.events[0]) : `${trigger.events.length} event types`),
  sample: (trigger, test) => ({ event: trigger.events[0] ?? 'file.created', occurredAt: now(), file: sampleFile(test), data: {} }),
  ...mediaTest,
  events: {
    listensTo: () => true,
    match: (trigger, event) => {
      if (!trigger.events.includes(event.type)) return null
      const payload = { event: event.type, occurredAt: event.occurredAt, file: event.file, changes: event.changes, data: event.data }
      if (trigger.filter && !compareValues(trigger.filter.operator, lookupPath(payload, trigger.filter.path), trigger.filter.value)) return null
      return payload
    },
  },
})
