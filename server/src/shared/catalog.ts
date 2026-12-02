import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { PieceAuthDefinition } from '../auth'
import { walkSteps, type Step } from '../dsl'
import type { StepMeta } from './run-types'

export type CatalogProp = {
  type: string
  displayName?: string
  description?: string
  required: boolean
  defaultValue?: unknown
  options?: { label: string; value: unknown }[]
  properties?: Record<string, CatalogProp>
  refreshers?: string[]
}

export type CatalogAction = { name: string; displayName: string; description: string; props: Record<string, CatalogProp>; blockers: string[]; idempotent: boolean; transfer: boolean }

export type CatalogPiece = {
  name: string
  version?: string
  section: string
  displayName: string
  description?: string
  logoUrl?: string
  builder: boolean
  draft: boolean
  note?: string
  auth: PieceAuthDefinition[]
  blockers: string[]
  actions: CatalogAction[]
}

export type TestStatus = 'pass' | 'fail' | 'skipped'

export type ActionResult = { status: TestStatus; reason?: string; at: string }

export type TestResults = { generatedAt: string; pieces: Record<string, { version?: string; actions: Record<string, ActionResult> }> }

export type ExposedAction = CatalogAction & { unverified: boolean }

export type ExposedPiece = Omit<CatalogPiece, 'actions'> & { actions: ExposedAction[] }

export const CATALOG_FILE = join(__dirname, '..', 'catalog.json')

let catalog: CatalogPiece[] | undefined

export function readCatalog(): CatalogPiece[] {
  catalog ??= JSON.parse(readFileSync(CATALOG_FILE, 'utf8')) as CatalogPiece[]
  return catalog
}

let results: { path: string; mtimeMs: number; value: TestResults } | undefined

export function readTestResults(path = process.env.CONTRACTS_RESULTS): TestResults | undefined {
  if (!path || !existsSync(path)) return undefined
  const mtimeMs = statSync(path).mtimeMs
  if (!results || results.path !== path || results.mtimeMs !== mtimeMs) {
    results = { path, mtimeMs, value: JSON.parse(readFileSync(path, 'utf8')) as TestResults }
  }
  return results.value
}

export function actionStatus(piece: CatalogPiece, action: string, tests = readTestResults()): TestStatus | undefined {
  const recorded = tests?.pieces[piece.name]
  if (!recorded || (recorded.version && piece.version && recorded.version !== piece.version)) return undefined
  return recorded.actions[action]?.status
}

export function exposedCatalog(): ExposedPiece[] {
  const tests = readTestResults()
  return readCatalog()
    .filter((piece) => !piece.draft && piece.blockers.length === 0)
    .map((piece) => ({
      ...piece,
      actions: piece.actions
        .filter((action) => action.blockers.length === 0 && actionStatus(piece, action.name, tests) !== 'fail')
        .map((action) => ({ ...action, unverified: actionStatus(piece, action.name, tests) !== 'pass' })),
    }))
    .filter((piece) => piece.actions.length > 0)
}

export function findExposedPiece(name: string): ExposedPiece | undefined {
  return exposedCatalog().find((piece) => piece.name === name)
}

export function isRunnable(pieceName: string, actionName: string): boolean {
  const piece = readCatalog().find((candidate) => candidate.name === pieceName)
  return Boolean(piece && !piece.draft && piece.blockers.length === 0 && piece.actions.some((action) => action.name === actionName && action.blockers.length === 0))
}

export function actionMeta(pieceName: string, actionName: string): StepMeta {
  const action = readCatalog().find((candidate) => candidate.name === pieceName)?.actions.find((candidate) => candidate.name === actionName)
  return { idempotent: Boolean(action?.idempotent), transfer: Boolean(action?.transfer) }
}

export function stepMetaFor(steps: Step[]): Record<string, StepMeta> {
  const meta: Record<string, StepMeta> = {}
  walkSteps(steps, (step) => {
    if (step.kind === 'piece') meta[step.name] = actionMeta(step.piece, step.action)
  })
  return meta
}
