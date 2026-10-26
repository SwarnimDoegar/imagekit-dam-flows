import { authMethods } from '../auth'
import { parseStepTree, STEP_NAME, ValidationError } from '../dsl'
import type { Step, StepOf } from '../dsl'
import type { Collections, NodeLayout } from '../shared/mongo'
import { findExposedPiece } from './catalog'

export { ValidationError }

const MAX_LAYOUT_NODES = 500

export function normalizeLayout(layout: unknown): NodeLayout | undefined {
  if (layout === undefined || layout === null) {
    return undefined
  }
  if (typeof layout !== 'object' || Array.isArray(layout)) {
    throw new ValidationError('layout must be an object of node positions')
  }
  const entries = Object.entries(layout as Record<string, unknown>)
  if (entries.length > MAX_LAYOUT_NODES) {
    throw new ValidationError('layout has too many nodes')
  }
  const normalized: NodeLayout = {}
  for (const [key, value] of entries) {
    const position = value as { x?: unknown; y?: unknown }
    if (key !== 'trigger' && !STEP_NAME.test(key)) {
      continue
    }
    if (typeof position?.x === 'number' && typeof position?.y === 'number' && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      normalized[key] = { x: Math.round(position.x), y: Math.round(position.y) }
    }
  }
  return normalized
}

type Problems = string[]

type AccountChecks = { accountId: string; collections: Collections; flowId?: string }

type ServerCheck<S extends Step> = (step: S, problems: Problems, context: AccountChecks) => Promise<void>

const pieceCheck: ServerCheck<StepOf<'piece'>> = async (step, problems, { accountId, collections }) => {
  const piece = findExposedPiece(step.piece)
  if (!piece) {
    problems.push(`Step "${step.name}": "${step.piece}" is not available in DAM Flows`)
    return
  }
  if (!piece.actions.some((action) => action.name === step.action)) {
    problems.push(`Step "${step.name}": "${piece.displayName}" has no available action "${step.action}"`)
  }
  if (!step.connectionId) {
    if (authMethods.needsConnection(piece.auth)) problems.push(`Step "${step.name}": choose the ${piece.displayName} account to use`)
    return
  }
  const connection = await collections.connections.findOne({ _id: step.connectionId, accountId })
  if (!connection) {
    problems.push(`Step "${step.name}": that account is not connected in this workspace`)
  } else if (connection.piece !== step.piece) {
    problems.push(`Step "${step.name}": the account "${connection.name}" is for ${connection.piece}`)
  }
}

const callFlowCheck: ServerCheck<StepOf<'callFlow'>> = async (step, problems, { accountId, collections }) => {
  const target = await collections.flows.findOne({ _id: step.flowId, accountId })
  if (!target) {
    problems.push(`Step "${step.name}": the flow to run was not found`)
  } else if (target.trigger.type !== 'flow.called') {
    problems.push(`Step "${step.name}": flow "${target.name}" must use the "Called by another flow" trigger`)
  }
}

const SERVER_CHECKS: { [K in Step['kind']]?: ServerCheck<StepOf<K>> } = {
  piece: pieceCheck,
  callFlow: callFlowCheck,
}

export async function validateSteps(raw: unknown, accountId: string, collections: Collections, flowId?: string): Promise<Step[]> {
  const tree = parseStepTree(raw, { flowId })
  const problems = [...tree.problems]
  const pending: Promise<void>[] = []
  tree.visit((step) => {
    const check = SERVER_CHECKS[step.kind] as ServerCheck<Step> | undefined
    if (check) pending.push(check(step, problems, { accountId, collections, flowId }))
  })
  await Promise.all(pending)
  if (problems.length > 0) {
    throw new ValidationError(problems.join('; '))
  }
  return tree.steps
}
