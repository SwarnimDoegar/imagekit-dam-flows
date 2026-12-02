import { parseFields, ValidationError } from '../fields'
import { STEP_NAME } from '../flow'
import type { Step, StepKind, StepOf } from '../flow'
import { branchStep } from './branch'
import { switchStep } from './switch'
import { splitOutStep } from './split-out'
import { aggregateStep } from './aggregate'
import { callFlowStep } from './call-flow'
import type { StepDefinition, StepLookups } from './define'
import { loopStep } from './loop'
import { pieceStep } from './piece'
import { waitStep } from './wait'

export type { ChildList, StepDefinition, StepLayout, StepLookups } from './define'
export { defineStep } from './define'

export const STEPS: { [K in StepKind]: StepDefinition<K> } = {
  piece: pieceStep,
  branch: branchStep,
  switch: switchStep,
  splitOut: splitOutStep,
  aggregate: aggregateStep,
  loop: loopStep,
  wait: waitStep,
  callFlow: callFlowStep,
}

export const STEP_LIST = Object.values(STEPS) as StepDefinition<StepKind>[]

export const PALETTE_STEPS = STEP_LIST.filter((definition) => definition.palette)

export const MAX_STEPS_PER_FLOW = 500

export function stepDefinition<K extends StepKind>(kind: K): StepDefinition<K> {
  return STEPS[kind]
}

export const definitionOf = <S extends Step>(step: S) => STEPS[step.kind] as unknown as StepDefinition<S['kind']>

export function childrenOf(step: Step) {
  const definition = definitionOf(step)
  return definition.childrenFor ? definition.childrenFor(step as never) : definition.children
}

export function childLists(step: Step): Step[][] {
  return childrenOf(step).map((child) => (child.path ?? [child.key]).reduce<unknown>((current, key) => (current as Record<string | number, unknown>)?.[key], step) as Step[] ?? [])
}

export function walkSteps(steps: Step[], visit: (step: Step) => void): void {
  for (const step of steps) {
    visit(step)
    for (const list of childLists(step)) walkSteps(list, visit)
  }
}

export const stepTitle = (step: Step, lookups: StepLookups = {}) => definitionOf(step).title(step as never, lookups)

export const stepKindLabel = (step: Step, lookups: StepLookups = {}) => definitionOf(step).kindLabel(step as never, lookups)

export const hasChildren = (step: Step) => childrenOf(step).length > 0

export type StepTreeResult = { steps: Step[]; problems: string[]; visit: (visitor: (step: Step) => void) => void }

export function parseStepTree(raw: unknown, context: { flowId?: string } = {}): StepTreeResult {
  const problems: string[] = []
  const names = new Set<string>()
  let count = 0

  const parseList = (value: unknown, where: string): Step[] => {
    if (!Array.isArray(value)) {
      problems.push(`${where} must be a list of steps`)
      return []
    }
    const parsed: Step[] = []
    for (const item of value) {
      const step = parseOne(item)
      if (step) parsed.push(step)
    }
    return parsed
  }

  const parseOne = (value: unknown): Step | undefined => {
    count += 1
    if (count > MAX_STEPS_PER_FLOW) {
      if (count === MAX_STEPS_PER_FLOW + 1) problems.push(`A flow can have at most ${MAX_STEPS_PER_FLOW} steps`)
      return undefined
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      problems.push('Every step must be an object')
      return undefined
    }
    const candidate = value as { name?: unknown; kind?: unknown }
    const name = typeof candidate.name === 'string' ? candidate.name : ''
    if (!STEP_NAME.test(name)) {
      problems.push(`Invalid step name "${name}" (letters, digits, underscores; must start with a letter)`)
      return undefined
    }
    if (names.has(name)) problems.push(`Duplicate step name "${name}"`)
    names.add(name)
    const definition = (STEPS as Record<string, StepDefinition<StepKind> | undefined>)[String(candidate.kind)]
    if (!definition) {
      problems.push(`Step "${name}": unknown step kind "${String(candidate.kind)}"`)
      return undefined
    }
    let step: Step
    try {
      step = { ...parseFields(definition.fields, value), kind: definition.kind, name } as Step
    } catch (error) {
      problems.push(`Step "${name}": ${(error as Error).message}`)
      return undefined
    }
    if (definition.kind === 'switch') {
      const raw = value as Record<string, unknown>
      const rules = raw.rules
      if (!Array.isArray(rules) || rules.length > 10) problems.push(`Step "${name}": add at most 10 rules`)
      const seen = new Set<string>()
      ;(step as StepOf<'switch'>).rules = (Array.isArray(rules) ? rules.slice(0, 10) : []).map((entry, index) => {
        const rule = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
        const ruleName = typeof rule.name === 'string' ? rule.name : ''
        if (!STEP_NAME.test(ruleName) || ruleName === 'fallback' || seen.has(ruleName)) problems.push(`Step "${name}": rule ${index + 1} needs a unique name`)
        seen.add(ruleName)
        let condition: StepOf<'switch'>['rules'][number]['condition'] = { left: '', operator: 'equals' }
        try { condition = parseFields({ condition: { type: 'condition', label: 'Condition', required: true } }, rule).condition as typeof condition } catch (error) { problems.push(`Step "${name}": rule ${index + 1}: ${(error as Error).message}`) }
        return { name: ruleName, condition, steps: parseList(rule.steps, `Step "${name}": rule ${index + 1}`) }
      })
      ;(step as StepOf<'switch'>).fallback = parseList(raw.fallback, `Step "${name}": fallback`)
    } else {
      for (const child of definition.children) {
        ;(step as unknown as Record<string, Step[]>)[child.key] = parseList((value as Record<string, unknown>)[child.key], `Step "${name}": the "${child.label}" path`)
      }
    }
    const problem = definition.refine?.(step as never, context)
    if (problem) problems.push(`Step "${name}": ${problem}`)
    return step
  }

  const steps = parseList(raw, 'steps')
  return { steps, problems, visit: (visitor) => walkSteps(steps, visitor) }
}

export function assertStepTree(raw: unknown, context: { flowId?: string } = {}): Step[] {
  const result = parseStepTree(raw, context)
  if (result.problems.length) throw new ValidationError(result.problems.join('; '))
  return result.steps
}

export type { StepOf }
