import { enforceTlsVerification, routeEgressThroughProxy } from '../runner/hardening'

enforceTlsVerification()
routeEgressThroughProxy(process.env.EGRESS_PROXY)

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { authMethods, isSignIn, type PieceAuthDefinition } from '../auth'
import { connectors, credentialsKey, type Connector, type ConnectorTest } from '../connectors'
import { text } from '../connectors/kit'
import { readCatalog, type ActionResult, type CatalogPiece, type TestResults, type TestStatus } from '../shared/catalog'
import type { ItemContext, RunTriggerContext } from '../shared/run-types'
import { executePieceAction, type Unlocked } from '../runner/activities'
import { hydrateOutputs, secretStrings } from '../runner/ap-context'
import { authTypes, getPiece } from '../runner/piece-registry'

const CONTRACTS_DIR = process.env.CONTRACTS_DIR ?? '/contracts'
const RESULTS_DIR = join(CONTRACTS_DIR, 'results')
const RESULTS_FILE = join(RESULTS_DIR, 'test-status.json')
const PAID_FILE = join(RESULTS_DIR, 'paid-passes.json')
const CREDENTIALS_FILE = join(CONTRACTS_DIR, 'credentials.local.json')
const EXAMPLE_FILE = join(CONTRACTS_DIR, 'credentials.example.json')
const DEFAULT_TIMEOUT_MS = 60_000
const RUN_PAID = process.env.CONTRACTS_PAID === '1'

type Credential = { method?: string; fields: Record<string, unknown>; testData?: Record<string, unknown> }

type TestOutcome = { action: string; status: TestStatus; reason?: string; durationMs?: number }

type Report = { piece: string; version?: string; blockers: string[]; outcomes: TestOutcome[]; untested: string[] }

function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : fallback
}

function writeAtomically(path: string, content: string): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, content)
  renameSync(temporary, path)
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function unlockFor(piece: string, credential: Credential): Promise<Unlocked> {
  const definitions: PieceAuthDefinition[] = authTypes(getPiece(piece))
  const candidates = authMethods.supported(definitions).filter(({ method }) => !isSignIn(method))
  const chosen = credential.method ? candidates.find(({ method }) => method.id === credential.method) : candidates[0]
  if (!chosen) throw new Error(`no sign-in method ${credential.method ? `"${credential.method}" ` : ''}that tests can use`)
  const stored = chosen.method.connect(chosen.definition, credential.fields).value
  const auth = await chosen.method.unlock(chosen.definition, stored, { accountId: 'contracts', connectionId: piece, version: 1 })
  return { auth, secrets: secretStrings(auth, chosen.method.publicFields(chosen.definition)) }
}

async function runTest(connector: Connector, test: ConnectorTest, index: number, credentials: Record<string, Credential>, context: ItemContext, paid: Record<string, string>, version: string): Promise<TestOutcome> {
  const paidKey = `${connector.piece}.${test.action}@${version}`
  if (test.paid && !RUN_PAID) {
    return paid[paidKey]
      ? { action: test.action, status: 'pass', reason: `passed in a paid run on ${paid[paidKey]}` }
      : { action: test.action, status: 'skipped', reason: 'spends paid units; run with CONTRACTS_PAID=1' }
  }
  let credential: Credential | undefined = test.auth
  if (!credential && authMethods.needsConnection(authTypes(getPiece(connector.piece)))) {
    const key = test.credentials ?? credentialsKey(connector)
    credential = credentials[key]
    if (!credential) return { action: test.action, status: 'skipped', reason: `no test account under "${key}" in credentials.local.json` }
  }
  const started = Date.now()
  try {
    const unlocked = credential ? await unlockFor(connector.piece, credential) : undefined
    const testContext: ItemContext = { ...context, trigger: { ...context.trigger, testData: credential?.testData ?? {} } as RunTriggerContext }
    const raw = await withTimeout(
      executePieceAction({
        accountId: 'contracts',
        flowId: 'contracts',
        runId: `contract-${connector.piece}`,
        invocation: `${index}-${test.action}`,
        step: { kind: 'piece', name: test.action.replace(/[^A-Za-z0-9_]/g, '_'), piece: connector.piece, action: test.action, input: test.input },
        context: testContext,
        unlocked,
      }),
      test.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
    const output = (await hydrateOutputs('contracts', { steps: { result: { output: raw } } })).steps.result.output
    const problem = test.check(output)
    if (!problem && test.saveAs) context.steps[test.saveAs] = { status: 'succeeded', output }
    if (test.paid) {
      if (problem) delete paid[paidKey]
      else paid[paidKey] = new Date().toISOString().slice(0, 10)
    }
    return { action: test.action, status: problem ? 'fail' : 'pass', reason: problem ?? undefined, durationMs: Date.now() - started }
  } catch (error) {
    if (test.paid) delete paid[paidKey]
    return { action: test.action, status: 'fail', reason: text((error as Error).message).slice(0, 300), durationMs: Date.now() - started }
  }
}

function summarise(outcomes: TestOutcome[], at: string): Record<string, ActionResult> {
  const byAction: Record<string, ActionResult> = {}
  for (const outcome of outcomes) {
    const previous = byAction[outcome.action]
    if (previous?.status === 'fail') continue
    if (outcome.status === 'fail' || !previous || (outcome.status === 'pass' && previous.status === 'skipped')) {
      byAction[outcome.action] = { status: outcome.status, reason: outcome.reason, at }
    }
  }
  return byAction
}

function credentialTemplate(piece: CatalogPiece): Credential | undefined {
  const usable = authMethods.supported(piece.auth).find(({ method }) => !isSignIn(method))
  if (!usable) return undefined
  const fields = Object.fromEntries(Object.entries(usable.method.fields(usable.definition)).map(([key, spec]) => [key, `<${spec.label}>`]))
  return { method: usable.method.id, fields }
}

function markdown(reports: Report[]): string {
  const lines = ['# Connector test report', '', `Generated ${new Date().toISOString()}.`, '', '| Connector | Version | Passed | Failed | Skipped | Listed without a test | Blocked by |', '|---|---|---|---|---|---|---|']
  for (const report of reports) {
    const count = (status: TestStatus) => report.outcomes.filter((outcome) => outcome.status === status).length
    lines.push(`| ${report.piece} | ${report.version ?? '?'} | ${count('pass')} | ${count('fail')} | ${count('skipped')} | ${report.untested.join(', ') || '-'} | ${report.blockers.join('; ') || '-'} |`)
  }
  lines.push('', '## Failures', '')
  const failures = reports.flatMap((report) => report.outcomes.filter((outcome) => outcome.status === 'fail').map((outcome) => `- **${report.piece}.${outcome.action}**: ${outcome.reason}`))
  lines.push(...(failures.length ? failures : ['None.']))
  return `${lines.join('\n')}\n`
}

async function main() {
  const wanted = new Set(process.argv.slice(2))
  const catalog = readCatalog()
  const unknown = [...wanted].filter((name) => !connectors().some((connector) => connector.piece === name))
  if (unknown.length) {
    console.error(`No connector file for: ${unknown.join(', ')}. Add server/src/connectors/<piece>.ts first.`)
    process.exit(2)
  }
  const selected = connectors().filter((connector) => wanted.size === 0 || wanted.has(connector.piece))
  const credentials = readJson<Record<string, Credential>>(CREDENTIALS_FILE, {})
  const paid = readJson<Record<string, string>>(PAID_FILE, {})
  const results = readJson<TestResults>(RESULTS_FILE, { generatedAt: '', pieces: {} })
  const run = `run-${Date.now().toString(36)}`
  const at = new Date().toISOString()
  const reports: Report[] = []

  for (const connector of selected) {
    const piece = catalog.find((candidate) => candidate.name === connector.piece)
    if (!piece) {
      console.log(`SKIP    ${connector.piece}: not in the catalog. Rebuild the server image.`)
      continue
    }
    const blockers = [...piece.blockers, ...piece.actions.flatMap((action) => action.blockers.map((reason) => `${action.name}: ${reason}`))]
    const context: ItemContext = { trigger: { kind: 'manual', at: new Date().toISOString(), payload: { run } } as RunTriggerContext, item: {}, steps: {} }
    const outcomes: TestOutcome[] = []
    for (const [index, test] of (connector.tests ?? []).entries()) {
      const outcome = await runTest(connector, test, index, credentials, context, paid, piece.version ?? 'unknown')
      outcomes.push(outcome)
      console.log(`${outcome.status.toUpperCase().padEnd(7)} ${connector.piece}.${test.action}${outcome.reason ? `  (${outcome.reason.slice(0, 160)})` : ''}`)
    }
    const tested = new Set(outcomes.map((outcome) => outcome.action))
    reports.push({ piece: connector.piece, version: piece.version, blockers, outcomes, untested: connector.actions.filter((action) => !tested.has(action)) })
    results.pieces[connector.piece] = { version: piece.version, actions: summarise(outcomes, at) }
  }

  const template = Object.fromEntries(
    catalog.flatMap((piece) => {
      const connector = connectors().find((candidate) => candidate.piece === piece.name)
      const credential = credentialTemplate(piece)
      return connector && credential ? [[credentialsKey(connector), credential]] : []
    }),
  )

  mkdirSync(RESULTS_DIR, { recursive: true })
  results.generatedAt = at
  writeAtomically(RESULTS_FILE, JSON.stringify(results, null, 2))
  writeAtomically(PAID_FILE, JSON.stringify(paid, null, 2))
  writeAtomically(join(RESULTS_DIR, 'report.md'), markdown(reports))
  writeAtomically(EXAMPLE_FILE, `${JSON.stringify(template, null, 2)}\n`)

  const failed = reports.flatMap((report) => report.outcomes.filter((outcome) => outcome.status === 'fail').map((outcome) => `${report.piece}.${outcome.action}`))
  console.log('')
  for (const report of reports) {
    const count = (status: TestStatus) => report.outcomes.filter((outcome) => outcome.status === status).length
    const summary = report.blockers.length ? `blocked: ${report.blockers.join('; ')}` : `${count('pass')} passed, ${count('fail')} failed, ${count('skipped')} skipped, ${report.untested.length} listed without a test`
    console.log(`  ${report.piece.padEnd(16)} ${summary}`)
  }
  console.log(`\nResults: ${RESULTS_FILE}. Credential template: ${EXAMPLE_FILE}.`)
  if (failed.length) {
    console.error(`\n${failed.length} test(s) failed: ${failed.join(', ')}. Failing actions are hidden from the builder.`)
    process.exit(1)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
