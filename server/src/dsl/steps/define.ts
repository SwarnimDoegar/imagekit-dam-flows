import type { FieldMap } from '../fields'
import type { StepKind, StepOf } from '../flow'

export type StepLookups = {
  pieceName?: (piece: string) => string | undefined
  actionName?: (piece: string, action: string) => string | undefined
  flowName?: (flowId: string) => string | undefined
}

export type ChildList = { key: string; label: string; path?: (string | number)[] }

export type StepLayout = 'single' | 'fork' | 'repeat'

export type StepDefinition<K extends StepKind> = {
  kind: K
  label: string
  description: string
  baseName: string
  palette?: { label: string; create: () => Omit<StepOf<K>, 'name'> }
  fields: FieldMap
  children: ChildList[]
  childrenFor?: (step: StepOf<K>) => ChildList[]
  layout: StepLayout
  loopItems?: (step: StepOf<K>) => string
  kindLabel: (step: StepOf<K>, lookups: StepLookups) => string
  title: (step: StepOf<K>, lookups: StepLookups) => string
  refine?: (step: StepOf<K>, context: { flowId?: string }) => string | undefined
}

export function defineStep<K extends StepKind>(definition: StepDefinition<K>): StepDefinition<K> {
  return definition
}
