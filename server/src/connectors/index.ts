import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Connector } from './kit'

export type { Check, Connector, ConnectorTest, TestAuth } from './kit'

const NOT_CONNECTORS = new Set(['index', 'kit'])

let loaded: Connector[] | undefined

export function connectors(): Connector[] {
  if (!loaded) {
    const files = readdirSync(__dirname).filter((file) => /\.(js|ts)$/.test(file) && !file.endsWith('.d.ts') && !NOT_CONNECTORS.has(file.replace(/\.(js|ts)$/, '')))
    const found = files.map((file) => (require(join(__dirname, file)) as { default?: Connector }).default).filter((connector): connector is Connector => Boolean(connector?.piece))
    const seen = new Set<string>()
    for (const connector of found) {
      if (seen.has(connector.piece)) throw new Error(`Two connector files describe "${connector.piece}"`)
      seen.add(connector.piece)
      const duplicate = connector.actions.find((action, index) => connector.actions.indexOf(action) !== index)
      if (duplicate) throw new Error(`Connector "${connector.piece}" lists "${duplicate}" twice`)
    }
    loaded = found.sort((left, right) => left.piece.localeCompare(right.piece))
  }
  return loaded
}

export function connectorFor(piece: string): Connector | undefined {
  return connectors().find((connector) => connector.piece === piece)
}

export const credentialsKey = (connector: Connector) => connector.credentials ?? connector.piece
