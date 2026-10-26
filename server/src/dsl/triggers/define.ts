import type { FieldMap } from '../fields'
import type { InputField, MediaEvent, ScheduleSpec, TestSetup, TriggerOf, TriggerType } from '../flow'

export type TriggerGroup = 'Media Library' | 'Schedule' | 'Other'

export type TriggerTestData = 'files' | 'form' | 'payload' | 'none'

export type TriggerDefaultsContext = { timezone: string }

export type TriggerNormalizeContext<T extends TriggerType> = { existing?: TriggerOf<T>; newToken: () => string }

export type TriggerDefinition<T extends TriggerType> = {
  type: T
  title: string
  description: string
  group: TriggerGroup
  fields: FieldMap
  refine?: (trigger: TriggerOf<T>) => string | undefined
  finish?: (trigger: TriggerOf<T>, context: TriggerNormalizeContext<T>) => TriggerOf<T>
  defaults: (context: TriggerDefaultsContext) => TriggerOf<T>
  summary: (trigger: TriggerOf<T>) => string
  sample: (trigger: TriggerOf<T>, test: TestSetup) => unknown
  testData: TriggerTestData
  usesFiles: boolean
  pickManyFiles?: (trigger: TriggerOf<T>) => boolean
  formInputs?: (trigger: TriggerOf<T>) => InputField[]
  runLabel: string
  runHint: string
  events?: {
    listensTo: (event: MediaEvent) => boolean
    match: (trigger: TriggerOf<T>, event: MediaEvent) => Record<string, unknown> | null
  }
  schedule?: (trigger: TriggerOf<T>) => { spec: ScheduleSpec; timezone: string }
}

export function defineTrigger<T extends TriggerType>(definition: TriggerDefinition<T>): TriggerDefinition<T> {
  return definition
}
