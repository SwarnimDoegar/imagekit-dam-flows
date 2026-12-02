import { existsSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { normalizeAuditEntry, parseAuditMessage } from './audit-log'

type Fixture = { probe: string; entry: Record<string, unknown>; expect?: string[] }

let failures = 0
const local = join(__dirname, 'fixtures')
const directory = existsSync(local) ? local : join(__dirname, '../../../src/engine/capture/fixtures')
for (const file of readdirSync(directory).filter((name) => name.endsWith('.json'))) {
  const fixtures = JSON.parse(readFileSync(join(directory, file), 'utf8')) as Fixture[]
  for (const fixture of fixtures) {
    try {
      const parsed = parseAuditMessage(JSON.stringify(fixture.entry))
      const events = parsed.entry ? normalizeAuditEntry(parsed.entry) : []
      const types = events.map((event) => event.type)
      console.log(`${fixture.entry.operation ?? 'skip'} -> ${types.join(', ') || '(none)'}`)
      if (fixture.expect && JSON.stringify(types) !== JSON.stringify(fixture.expect)) failures++
    } catch (error) {
      failures++
      console.error(`${fixture.probe}: ${String(error)}`)
    }
  }
}
if (failures) process.exitCode = 1
