import { parseFields, ValidationError } from '../fields'
import type { InputField, MediaEvent, TriggerConfig, TriggerOf, TriggerType } from '../flow'
import type { TriggerDefinition, TriggerGroup } from './define'
import { flowCalled, manual, webhook } from './direct'
import { additionalMediaTriggers, fileMoved, fileUploaded, imagekitEvent, metadataChanged, tagsChanged } from './media'
import { scheduled, scheduledSearch } from './scheduled'

export type { TriggerDefinition, TriggerGroup, TriggerTestData } from './define'
export { defineTrigger } from './define'
export { describeSchedule } from './scheduled'

export const TRIGGERS: { [T in TriggerType]: TriggerDefinition<T> } = {
  ...additionalMediaTriggers,
  'file.uploaded': fileUploaded,
  'file.moved': fileMoved,
  'tags.changed': tagsChanged,
  'metadata.changed': metadataChanged,
  manual,
  schedule: scheduled,
  'search.scheduled': scheduledSearch,
  'imagekit.event': imagekitEvent,
  webhook,
  'flow.called': flowCalled,
}

export const TRIGGER_GROUPS: TriggerGroup[] = ['Media Library', 'Schedule', 'Other']

export const TRIGGER_LIST = Object.values(TRIGGERS) as TriggerDefinition<TriggerType>[]

export function triggerDefinition<T extends TriggerType>(type: T): TriggerDefinition<T> {
  const definition = TRIGGERS[type]
  if (!definition) throw new ValidationError(`Unknown trigger type "${String(type)}"`)
  return definition
}

export const definitionFor = <T extends TriggerConfig>(trigger: T) => triggerDefinition(trigger.type) as unknown as TriggerDefinition<T['type']>

export function triggerTitle(type: string): string {
  return (TRIGGERS as Record<string, TriggerDefinition<TriggerType> | undefined>)[type]?.title ?? type
}

export const triggerSummary = (trigger: TriggerConfig) => definitionFor(trigger).summary(trigger as never)

export function normalizeTrigger(raw: unknown, existing?: TriggerConfig, newToken: () => string = () => ''): TriggerConfig {
  const input = (raw ?? { type: 'manual' }) as { type?: unknown }
  const definition = triggerDefinition(input.type as TriggerType) as TriggerDefinition<TriggerType>
  const parsed = { ...parseFields(definition.fields, input), type: definition.type } as TriggerOf<TriggerType>
  const problem = definition.refine?.(parsed)
  if (problem) throw new ValidationError(problem)
  const previous = existing?.type === definition.type ? existing : undefined
  return definition.finish ? definition.finish(parsed, { existing: previous, newToken }) : parsed
}

export function eventTriggerTypes(event: MediaEvent): TriggerType[] {
  return TRIGGER_LIST.filter((definition) => definition.events?.listensTo(event)).map((definition) => definition.type)
}

export function matchEvent(trigger: TriggerConfig, event: MediaEvent): Record<string, unknown> | null {
  return definitionFor(trigger).events?.match(trigger as never, event) ?? null
}

export function scheduleOf(trigger: TriggerConfig) {
  return definitionFor(trigger).schedule?.(trigger as never)
}

export function formInputsOf(trigger: TriggerConfig): InputField[] | undefined {
  return definitionFor(trigger).formInputs?.(trigger as never)
}

export function checkFormInputs(fields: InputField[], inputs: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const field of fields) {
    const value = inputs[field.key]
    const empty = value === undefined || value === null || value === ''
    if (field.required && empty) {
      throw new ValidationError(`"${field.label}" is required`)
    }
    if (empty) continue
    if (field.type === 'number') {
      if (!Number.isFinite(Number(value))) throw new ValidationError(`"${field.label}" must be a number`)
      clean[field.key] = Number(value)
    } else if (field.type === 'yesno') {
      clean[field.key] = value === true || value === 'true'
    } else {
      clean[field.key] = String(value)
    }
  }
  return clean
}
