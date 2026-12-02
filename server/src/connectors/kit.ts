export type Check = (output: unknown) => string | null

export type TestAuth = { method?: string; fields: Record<string, unknown> }

export type ConnectorTest = {
  action: string
  input: Record<string, unknown>
  check: Check
  credentials?: string
  auth?: TestAuth
  timeoutMs?: number
  saveAs?: string
  paid?: boolean
}

export type Connector = {
  piece: string
  actions: string[]
  tests?: ConnectorTest[]
  section?: string
  credentials?: string
  builder?: boolean
  draft?: boolean
  note?: string
  idempotent?: string[]
  dataTransfer?: string[]
}

export function defineConnector(connector: Connector): Connector {
  return connector
}

export const text = (output: unknown) => (typeof output === 'string' ? output : JSON.stringify(output) ?? 'undefined')

export const equals =
  (expected: unknown): Check =>
  (output) =>
    JSON.stringify(output) === JSON.stringify(expected) ? null : `expected ${JSON.stringify(expected)}, got ${text(output).slice(0, 200)}`

export const contains =
  (...parts: string[]): Check =>
  (output) => {
    const missing = parts.filter((part) => !text(output).includes(part))
    return missing.length ? `output is missing ${missing.map((part) => JSON.stringify(part)).join(', ')}: ${text(output).slice(0, 200)}` : null
  }

export const lacks =
  (part: string): Check =>
  (output) =>
    text(output).includes(part) ? `output still contains ${part}` : null

export const fileRef: Check = (output) => (/s3:\/\/[^/]+\/accounts\//.test(text(output)) ? null : `expected a stored file reference, got ${text(output).slice(0, 200)}`)

export const numberBetween =
  (min: number, max: number): Check =>
  (output) => {
    const value = Number(output)
    return value >= min && value <= max ? null : `expected a number between ${min} and ${max}, got ${text(output)}`
  }

export const lengthIs =
  (length: number): Check =>
  (output) =>
    typeof output === 'string' && output.length === length ? null : `expected a string of length ${length}, got ${text(output).slice(0, 80)}`

export const succeeds: Check = () => null

export const all =
  (...checks: Check[]): Check =>
  (output) =>
    checks.map((check) => check(output)).find((problem) => problem !== null) ?? null

export const SAMPLES = {
  image: 'https://ik.imagekit.io/demo/default-image.jpg',
  pdf: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf',
  csv: 'name,age\nAnn,30\nBob,40\nAnn,30',
  textFile: `data:text/plain;base64,${Buffer.from('hello contract').toString('base64')}`,
}
