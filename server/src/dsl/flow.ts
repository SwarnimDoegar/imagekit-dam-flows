export type ConditionOperator = 'equals' | 'not_equals' | 'greater_than' | 'less_than' | 'contains' | 'exists'

export type Condition = {
  left: unknown
  operator: ConditionOperator
  right?: unknown
}

export type OnError = 'fail' | 'continue'

export type PieceStep = {
  kind: 'piece'
  name: string
  piece: string
  action: string
  connectionId?: string
  input: Record<string, unknown>
  onError?: OnError
  detached?: boolean
}

export type BranchStep = {
  kind: 'branch'
  name: string
  condition: Condition
  then: Step[]
  else: Step[]
}

export type SwitchStep = { kind: 'switch'; name: string; rules: { name: string; condition: Condition; steps: Step[] }[]; fallback: Step[] }
export type SplitOutStep = { kind: 'splitOut'; name: string; list: string }
export type AggregateStep = { kind: 'aggregate'; name: string; field: string }

export type LoopStep = {
  kind: 'loop'
  name: string
  items: string
  steps: Step[]
}

export type WaitUnit = 'seconds' | 'minutes' | 'hours' | 'days'

export type WaitStep = {
  kind: 'wait'
  name: string
  mode?: 'duration' | 'until'
  duration?: number
  unit?: WaitUnit
  until?: string
}

export type CallFlowStep = {
  kind: 'callFlow'
  name: string
  flowId: string
  input: Record<string, unknown>
  wait: boolean
}

export type Step = PieceStep | BranchStep | SwitchStep | LoopStep | WaitStep | CallFlowStep | SplitOutStep | AggregateStep

export type StepKind = Step['kind']

export type StepOf<K extends StepKind> = Extract<Step, { kind: K }>

export type FileKind = 'image' | 'video' | 'document' | 'other'

export type InputFieldType = 'text' | 'number' | 'yesno' | 'folder'

export type InputField = { key: string; label: string; type: InputFieldType; required: boolean }

export type ScheduleSpec =
  | { every: 'once'; at: string }
  | { every: 'minutes'; interval: number }
  | { every: 'hours'; interval: number }
  | { every: 'day'; at: string }
  | { every: 'week'; at: string; days: number[] }
  | { every: 'month'; at: string; dayOfMonth: number }
  | { every: 'cron'; expression: string }

export type SearchQuery = {
  folder?: string
  tags?: string[]
  metadataField?: string
  metadataValue?: string
  uploadedWithinDays?: number
  fileKinds?: FileKind[]
}

export type EventFilter = { path: string; operator: ConditionOperator; value?: string }

export type EventTriggerCommon = { acceptFlowEvents?: boolean }

export type NewMediaTriggerType =
  | 'file.version.uploaded' | 'file.copied' | 'file.renamed' | 'file.deleted'
  | 'aitags.changed' | 'description.changed' | 'publish.changed'
  | 'version.restored' | 'version.deleted' | 'extension.completed'
  | 'access.changed' | 'collection.assets.added' | 'collection.assets.removed'
  | 'folder.created' | 'folder.renamed' | 'folder.moved' | 'folder.deleted' | 'folder.metadata.changed'

export type NewMediaTriggerConfig = {
  [T in NewMediaTriggerType]: { type: T; folder?: string; fileKinds?: FileKind[]; tag?: string; change?: 'added' | 'removed' | 'any'; status?: 'published' | 'unpublished' | 'any'; extension?: string; collection?: string } & EventTriggerCommon
}[NewMediaTriggerType]

export type TriggerConfig =
  | NewMediaTriggerConfig
  | ({ type: 'file.uploaded'; folder?: string; fileKinds?: FileKind[] } & EventTriggerCommon)
  | ({ type: 'file.moved'; folder?: string } & EventTriggerCommon)
  | ({ type: 'tags.changed'; change: 'added' | 'removed' | 'any'; tag?: string; folder?: string } & EventTriggerCommon)
  | ({ type: 'metadata.changed'; field?: string; value?: string; folder?: string } & EventTriggerCommon)
  | { type: 'manual'; inputs: InputField[]; needsFiles: boolean }
  | { type: 'schedule'; schedule: ScheduleSpec; timezone: string }
  | { type: 'search.scheduled'; schedule: ScheduleSpec; timezone: string; query: SearchQuery; limit: number; fetchAll?: boolean }
  | ({ type: 'imagekit.event'; events: string[]; filter?: EventFilter } & EventTriggerCommon)
  | { type: 'webhook'; token?: string; signing?: { enabled: boolean }; secret?: string }
  | { type: 'flow.called'; inputs: InputField[] }

export type TriggerType = TriggerConfig['type']

export type TriggerOf<T extends TriggerType> = Extract<TriggerConfig, { type: T }>

export type MediaFile = {
  fileId: string
  name: string
  filePath: string
  folder: string
  url: string
  fileType: FileKind
  mime?: string
  size?: number
  tags: string[]
  customMetadata: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export type FileChange = { before: unknown; after: unknown }

export type FlowMarker = { flowId: string; runId: string; depth: number }

export type EventActor = { kind: 'user' | 'apiKey' | 'system' | 'flow'; id?: string; name?: string }

export type MediaEvent = {
  id: string
  type: string
  accountId: string
  occurredAt: string
  file?: MediaFile
  changes?: Record<string, FileChange>
  data?: unknown
  actor?: EventActor
  flow?: FlowMarker
}

export type TestSetup = { inputs: Record<string, unknown>; files: MediaFile[]; payload?: unknown }

export type Option<T = string> = { value: T; label: string; group?: string }

export const CONDITION_OPERATORS: Option<ConditionOperator>[] = [
  { value: 'equals', label: 'is equal to' },
  { value: 'not_equals', label: 'is not equal to' },
  { value: 'greater_than', label: 'is greater than' },
  { value: 'less_than', label: 'is less than' },
  { value: 'contains', label: 'contains' },
  { value: 'exists', label: 'is not empty' },
]

export const FILE_KINDS: Option<FileKind>[] = [
  { value: 'image', label: 'Images' },
  { value: 'video', label: 'Videos' },
  { value: 'document', label: 'Documents' },
  { value: 'other', label: 'Other files' },
]

export const IMAGEKIT_EVENTS: Option[] = [
  { value: 'file.created', label: 'File created', group: 'Files' },
  { value: 'file.updated', label: 'File updated', group: 'Files' },
  { value: 'file.deleted', label: 'File deleted', group: 'Files' },
  { value: 'file-version.created', label: 'File version created', group: 'Files' },
  { value: 'file-version.deleted', label: 'File version deleted', group: 'Files' },
  ...[
    'file.version.created', 'file.moved', 'file.renamed', 'file.tags.changed', 'file.aiTags.changed',
    'file.customMetadata.changed', 'file.description.changed', 'file.publishStatus.changed',
    'file.version.restored', 'file.version.deleted', 'file.extension.completed', 'file.access.changed',
    'folder.access.changed', 'collection.assets.added', 'collection.assets.removed',
    'collection.renamed', 'collection.deleted', 'folder.created', 'folder.renamed',
    'folder.moved', 'folder.deleted', 'folder.updated', 'folder.copied',
  ].map((value) => ({ value, label: value.replace(/\./g, ' '), group: 'Media Library' })),
  { value: 'upload.pre-transform.success', label: 'Pre-upload transformation succeeded', group: 'Upload transformations' },
  { value: 'upload.pre-transform.error', label: 'Pre-upload transformation failed', group: 'Upload transformations' },
  { value: 'upload.post-transform.success', label: 'Post-upload transformation succeeded', group: 'Upload transformations' },
  { value: 'upload.post-transform.error', label: 'Post-upload transformation failed', group: 'Upload transformations' },
  { value: 'video.transformation.accepted', label: 'Video transformation accepted', group: 'Video' },
  { value: 'video.transformation.ready', label: 'Video transformation ready', group: 'Video' },
  { value: 'video.transformation.error', label: 'Video transformation failed', group: 'Video' },
]

export const WAIT_UNITS: Option<WaitUnit>[] = [
  { value: 'seconds', label: 'seconds' },
  { value: 'minutes', label: 'minutes' },
  { value: 'hours', label: 'hours' },
  { value: 'days', label: 'days' },
]

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export const MAX_CHAIN_DEPTH = 3
export const MAX_CALL_DEPTH = MAX_CHAIN_DEPTH
export const MAX_LOOP_ITEMS = 1000
export const MAX_SEARCH_RESULTS = 1000
export const STEP_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/

export function waitMilliseconds(step: Pick<WaitStep, 'duration' | 'unit'>): number {
  const unit = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 }[step.unit ?? 'seconds']
  return Math.round((step.duration ?? 0) * unit)
}

export function describeDuration(duration: number, unit: WaitUnit): string {
  return `${duration} ${duration === 1 ? unit.replace(/s$/, '') : unit}`
}

export function folderOf(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index <= 0 ? '/' : `${filePath.slice(0, index)}/`
}

export function normalizeFolder(folder: string): string {
  return `/${folder.replace(/^\/+|\/+$/g, '')}/`.replace('//', '/')
}

export function inFolder(filePath: string, folder?: string): boolean {
  return !folder || filePath.startsWith(normalizeFolder(folder))
}

export function fileKindOf(name: string, mime?: string): FileKind {
  const lower = `${mime ?? ''} ${name.toLowerCase()}`
  if (/image\/|\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?)\b/.test(lower)) return 'image'
  if (/video\/|\.(mp4|mov|webm|mkv|avi|m3u8)\b/.test(lower)) return 'video'
  if (/application\/pdf|\.(pdf|docx?|xlsx?|pptx?|txt|csv)\b/.test(lower)) return 'document'
  return 'other'
}

export const EXAMPLE_FILE: MediaFile = {
  fileId: 'example',
  name: 'blue-trail-runner.jpg',
  filePath: '/products/blue-trail-runner.jpg',
  folder: '/products/',
  url: 'https://ik.imagekit.io/demo/default-image.jpg',
  fileType: 'image',
  tags: ['shoes', 'sale'],
  customMetadata: { status: 'approved' },
  createdAt: '2026-10-23T09:00:00.000Z',
  updatedAt: '2026-10-23T09:05:00.000Z',
}
