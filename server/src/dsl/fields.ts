import { CONDITION_OPERATORS, normalizeFolder } from './flow'
import type { Condition, EventFilter, InputField, Option, ScheduleSpec } from './flow'
import { checkPath } from './paths'

export class ValidationError extends Error {}

type Shape = Record<string, unknown>

type Common = {
  label: string
  help?: string
  placeholder?: string
  required?: boolean
  visibleWhen?: (parent: Shape) => boolean
}

export type TextField = Common & { type: 'text'; max?: number; multiline?: boolean; secret?: boolean }
export type NumberField = Common & { type: 'number'; min?: number; max?: number; integer?: boolean; unit?: string; default?: number; message?: string }
export type BooleanField = Common & { type: 'boolean'; trueLabel?: string; falseLabel?: string; default?: boolean }
export type SelectField = Common & { type: 'select'; options: Option<string>[]; default?: string }
export type MultiSelectField = Common & { type: 'multiSelect'; options: Option<string>[]; min?: number; message?: string }
export type FolderField = Common & { type: 'folder' }
export type TagsField = Common & { type: 'tags'; max?: number }
export type TimezoneField = Common & { type: 'timezone' }
export type ScheduleField = Common & { type: 'schedule' }
export type InputFieldsField = Common & { type: 'inputFields'; noun: string }
export type EventFilterField = Common & { type: 'eventFilter'; paths: Option<string>[] }
export type ConditionField = Common & { type: 'condition' }
export type TemplateField = Common & { type: 'template' }
export type RecordField = Common & { type: 'record' }
export type ObjectField = Common & { type: 'object'; fields: FieldMap; refine?: (value: Shape) => string | undefined }

export type FieldSpec =
  | TextField
  | NumberField
  | BooleanField
  | SelectField
  | MultiSelectField
  | FolderField
  | TagsField
  | TimezoneField
  | ScheduleField
  | InputFieldsField
  | EventFilterField
  | ConditionField
  | TemplateField
  | RecordField
  | ObjectField

export type FieldType = FieldSpec['type']

export type FieldMap = Record<string, FieldSpec>

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const INPUT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,40}$/
const INPUT_TYPES = new Set(['text', 'number', 'yesno', 'folder'])
const MAX_INPUT_FIELDS = 20

const isEmpty = (value: unknown) => value === undefined || value === null || value === ''

function fail(spec: FieldSpec, message: string): never {
  throw new ValidationError(message.includes('{label}') ? message.replace('{label}', spec.label) : message)
}

function parseText(spec: { label: string; required?: boolean }, value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    if (spec.required && isEmpty(value)) throw new ValidationError(`${spec.label} is required`)
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed.length > max) throw new ValidationError(`${spec.label} is too long (max ${max} characters)`)
  if (!trimmed && spec.required) throw new ValidationError(`${spec.label} is required`)
  return trimmed || undefined
}

function parseNumber(spec: NumberField, value: unknown): number | undefined {
  if (isEmpty(value)) {
    if (spec.default !== undefined) return spec.default
    if (spec.required) fail(spec, '{label} is required')
    return undefined
  }
  const number = Number(value)
  const range = spec.min !== undefined && spec.max !== undefined ? ` ${spec.min} to ${spec.max}` : ''
  const message = spec.message ?? `{label} must be a ${spec.integer ? 'whole number' : 'number'}${range}`
  if (!Number.isFinite(number) || (spec.integer && !Number.isInteger(number))) fail(spec, message)
  if ((spec.min !== undefined && number < spec.min) || (spec.max !== undefined && number > spec.max)) fail(spec, message)
  return number
}

function parseSchedule(value: unknown): ScheduleSpec {
  const raw = (value ?? {}) as Shape
  const interval = Number(raw.interval)
  switch (raw.every) {
    case 'once': {
      if (typeof raw.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(raw.at) || !Number.isFinite(Date.parse(raw.at))) throw new ValidationError('Choose a valid UTC date and time')
      return { every: 'once', at: new Date(raw.at).toISOString() }
    }
    case 'minutes':
      if (!Number.isInteger(interval) || interval < 1 || interval > 1440) throw new ValidationError('Run every 1 to 1440 minutes')
      return { every: 'minutes', interval }
    case 'hours':
      if (!Number.isInteger(interval) || interval < 1 || interval > 168) throw new ValidationError('Run every 1 to 168 hours')
      return { every: 'hours', interval }
    case 'day':
      if (typeof raw.at !== 'string' || !TIME.test(raw.at)) throw new ValidationError('Time must look like 09:30')
      return { every: 'day', at: raw.at }
    case 'week': {
      if (typeof raw.at !== 'string' || !TIME.test(raw.at)) throw new ValidationError('Time must look like 09:30')
      const days = Array.isArray(raw.days) ? Array.from(new Set(raw.days.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))).sort() : []
      if (days.length === 0) throw new ValidationError('Choose at least one day of the week')
      return { every: 'week', at: raw.at, days }
    }
    case 'month':
      if (typeof raw.at !== 'string' || !TIME.test(raw.at)) throw new ValidationError('Time must look like 09:30')
      if (!Number.isInteger(Number(raw.dayOfMonth)) || Number(raw.dayOfMonth) < 1 || Number(raw.dayOfMonth) > 31) throw new ValidationError('Day of month must be 1 to 31')
      return { every: 'month', at: raw.at, dayOfMonth: Number(raw.dayOfMonth) }
    case 'cron':
      if (typeof raw.expression !== 'string' || raw.expression.trim().split(/\s+/).length !== 5) throw new ValidationError('Cron expression must have five fields')
      return { every: 'cron', expression: raw.expression.trim() }
    default:
      throw new ValidationError('Choose how often the flow runs')
  }
}

function parseTimezone(spec: TimezoneField, value: unknown): string {
  const zone = parseText({ label: spec.label }, value, 64) ?? 'UTC'
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
  } catch {
    throw new ValidationError(`Unknown time zone "${zone}"`)
  }
  return zone
}

function parseInputFields(value: unknown): InputField[] {
  if (isEmpty(value)) return []
  if (!Array.isArray(value) || value.length > MAX_INPUT_FIELDS) throw new ValidationError(`Add at most ${MAX_INPUT_FIELDS} fields`)
  const keys = new Set<string>()
  return value.map((raw) => {
    const field = (raw ?? {}) as Partial<InputField>
    if (!field.key || !INPUT_KEY.test(field.key)) throw new ValidationError(`Field key "${field.key ?? ''}" must start with a letter and use letters, digits or underscores`)
    if (keys.has(field.key)) throw new ValidationError(`Duplicate field "${field.key}"`)
    keys.add(field.key)
    return {
      key: field.key,
      label: parseText({ label: 'Field label' }, field.label, 80) ?? field.key,
      type: INPUT_TYPES.has(field.type as string) ? (field.type as InputField['type']) : 'text',
      required: Boolean(field.required),
    }
  })
}

function parseEventFilter(value: unknown): EventFilter | undefined {
  const raw = (value ?? {}) as Partial<EventFilter>
  if (!raw.path) return undefined
  const problem = checkPath(raw.path)
  if (problem) throw new ValidationError(problem)
  if (!CONDITION_OPERATORS.some((operator) => operator.value === raw.operator)) throw new ValidationError('Choose how to compare the value')
  return { path: raw.path, operator: raw.operator as EventFilter['operator'], value: parseText({ label: 'Filter value' }, raw.value, 200) }
}

function parseCondition(spec: ConditionField, value: unknown): Condition {
  const raw = (value ?? {}) as Partial<Condition>
  if (!CONDITION_OPERATORS.some((operator) => operator.value === raw.operator)) fail(spec, '{label}: choose how to compare the values')
  return { left: raw.left ?? '', operator: raw.operator as Condition['operator'], right: raw.right }
}

export function parseField(spec: FieldSpec, value: unknown): unknown {
  switch (spec.type) {
    case 'text':
      return parseText(spec, value, spec.max ?? (spec.multiline ? 5000 : 200))
    case 'number':
      return parseNumber(spec, value)
    case 'boolean':
      return value === undefined || value === null || value === '' ? (spec.default ?? false) : value === true || value === 'true'
    case 'select': {
      if (spec.options.some((option) => option.value === value)) return value
      if (spec.default !== undefined) return spec.default
      if (spec.required || !isEmpty(value)) fail(spec, 'Choose a value for {label}')
      return undefined
    }
    case 'multiSelect': {
      const picked = Array.isArray(value) ? Array.from(new Set(value.filter((item) => spec.options.some((option) => option.value === item)))) : []
      if (picked.length < (spec.min ?? 0)) fail(spec, spec.message ?? `Choose at least ${spec.min} for {label}`)
      return picked.length ? picked : undefined
    }
    case 'folder': {
      const raw = parseText(spec, value, 500)
      return raw ? normalizeFolder(raw) : undefined
    }
    case 'tags': {
      const tags = Array.isArray(value) ? value.map((tag) => parseText({ label: 'Tag' }, tag, 100)).filter((tag): tag is string => Boolean(tag)).slice(0, spec.max ?? 20) : []
      if (spec.required && tags.length === 0) fail(spec, '{label} is required')
      return tags.length ? tags : undefined
    }
    case 'timezone':
      return parseTimezone(spec, value)
    case 'schedule':
      return parseSchedule(value)
    case 'inputFields':
      return parseInputFields(value)
    case 'eventFilter':
      return parseEventFilter(value)
    case 'condition':
      return parseCondition(spec, value)
    case 'template': {
      if (spec.required && (typeof value !== 'string' || !value.trim())) fail(spec, '{label} is required')
      return value
    }
    case 'record': {
      if (isEmpty(value)) return {}
      if (typeof value !== 'object' || Array.isArray(value)) fail(spec, '{label} must be a set of named values')
      return value
    }
    case 'object':
      return parseFields(spec.fields, value, spec.refine)
  }
}

export function parseFields<T extends Shape = Shape>(fields: FieldMap, value: unknown, refine?: (value: Shape) => string | undefined): T {
  const raw = (value && typeof value === 'object' ? value : {}) as Shape
  const parsed: Shape = {}
  for (const [key, spec] of Object.entries(fields)) {
    const result = parseField(spec, raw[key])
    if (result !== undefined) parsed[key] = result
  }
  const problem = refine?.(parsed)
  if (problem) throw new ValidationError(problem)
  return parsed as T
}

export function visibleFields(fields: FieldMap, value: Shape): [string, FieldSpec][] {
  return Object.entries(fields).filter(([, spec]) => !spec.visibleWhen || spec.visibleWhen(value))
}
