import type { ReactNode } from 'react'
import { resolveTemplates } from '@dsl'
import type { StepKind, StepOf } from '@dsl'
import type { InsertTarget, StepPath } from '../tree'
import type { CatalogPiece, Connection, Flow } from '../types'
import { sampleLoopItem, type SampleData } from '../variables'

export type StepEditorProps<K extends StepKind> = {
  step: StepOf<K>
  flow: Flow
  path: StepPath
  sample: SampleData
  catalog: CatalogPiece[]
  flows: Flow[]
  connections: Connection[]
  update: (patch: (step: StepOf<K>) => StepOf<K>) => void
  nameField: ReactNode
  inputColumn: ReactNode
  deleteButton: ReactNode
  onClose: () => void
  onTarget: (target: InsertTarget, label: string) => void
  onTested: (stepName: string, output: unknown) => void
}

export function sampleContext(flow: Flow, path: StepPath, sample: SampleData) {
  const item = sampleLoopItem(flow, path, sample)
  return {
    trigger: sample.trigger ?? {},
    steps: Object.fromEntries(Object.entries(sample.steps).map(([name, output]) => [name, { status: 'succeeded', output }])),
    loop: item !== undefined ? { item, index: 0 } : undefined,
  }
}

export function preview(value: unknown, context: unknown): unknown {
  try {
    return resolveTemplates(value, context)
  } catch {
    return undefined
  }
}
