import { definitionFor, triggerDefinition } from '@dsl'
import type { TestSetup, TriggerConfig, TriggerType } from '@dsl'

export type { TestSetup }

const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export const defaultTrigger = (type: TriggerType): TriggerConfig => triggerDefinition(type).defaults({ timezone: browserZone() })

export const samplePayload = (trigger: TriggerConfig, test: TestSetup): unknown => definitionFor(trigger).sample(trigger as never, test)

export const sampleTriggerContext = (trigger: TriggerConfig, test: TestSetup) => ({ kind: trigger.type, at: new Date().toISOString(), user: 'you', inputs: test.inputs })

export function runPayloadFor(trigger: TriggerConfig, test: TestSetup): { inputs?: Record<string, unknown>; fileIds?: string[]; payload?: unknown } {
  if (trigger.type === 'manual') return { inputs: test.inputs, fileIds: test.files.map((file) => file.fileId) }
  return { payload: samplePayload(trigger, test) }
}
