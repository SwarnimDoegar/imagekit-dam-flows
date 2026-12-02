import { readFileSync, writeFileSync } from 'node:fs'
import { assessPiece, blockers } from '../capabilities'
import { connectors } from '../connectors'
import { CATALOG_FILE, type CatalogPiece, type CatalogProp } from '../shared/catalog'
import { authTypes, getPiece, installedPieces, packageNameFor, type AnyProp } from '../runner/piece-registry'

const describeProp = (prop: AnyProp): CatalogProp => ({
  type: prop.type,
  displayName: prop.displayName,
  description: prop.description,
  required: Boolean(prop.required),
  defaultValue: prop.defaultValue,
  options: prop.options?.options?.map((option) => ({ label: option.label, value: option.value })),
  properties: prop.properties ? describeProps(prop.properties) : undefined,
  refreshers: prop.refreshers?.length ? prop.refreshers : undefined,
})

const describeProps = (props: Record<string, AnyProp> = {}): Record<string, CatalogProp> => Object.fromEntries(Object.entries(props).map(([key, prop]) => [key, describeProp(prop)]))

const CATEGORY_SECTIONS: Record<string, string> = {
  ARTIFICIAL_INTELLIGENCE: 'AI',
  COMMERCE: 'Commerce',
  MARKETING: 'Marketing and websites',
  CONTENT_AND_FILES: 'Files and storage',
  PRODUCTIVITY: 'Productivity',
  COMMUNICATION: 'Messaging',
  DEVELOPER_TOOLS: 'Developer tools',
}

function versionOf(pieceName: string): string | undefined {
  const packageName = packageNameFor(pieceName)
  if (!packageName) return 'local'
  return (JSON.parse(readFileSync(require.resolve(`${packageName}/package.json`), 'utf8')) as { version?: string }).version
}

const problems: string[] = []
const installed = new Set(installedPieces())

const catalog: CatalogPiece[] = connectors().flatMap((connector) => {
  if (!installed.has(connector.piece)) {
    problems.push(`connectors/${connector.piece}: the piece is not installed. Run npm install @activepieces/piece-${connector.piece} in server/`)
    return []
  }
  const piece = getPiece(connector.piece)
  const available = piece.actions()
  const unknown = connector.actions.filter((name) => !available[name])
  const unlisted = [...(connector.idempotent ?? []), ...(connector.dataTransfer ?? [])].filter((name) => !connector.actions.includes(name))
  if (unlisted.length) {
    problems.push(`connectors/${connector.piece}: ${unlisted.join(', ')} appear under idempotent or dataTransfer but are not in actions`)
  }
  if (unknown.length) {
    problems.push(`connectors/${connector.piece}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not actions of this piece. It has: ${Object.keys(available).join(', ')}`)
  }
  const listed = connector.actions.filter((name) => available[name])
  const assessment = assessPiece(connector.piece, listed)
  const categories = (piece as unknown as { categories?: string[] }).categories ?? []
  return [
    {
      name: connector.piece,
      version: versionOf(connector.piece),
      section: connector.section ?? categories.map((category) => CATEGORY_SECTIONS[category]).find(Boolean) ?? 'Other',
      displayName: piece.displayName,
      description: piece.description,
      logoUrl: piece.logoUrl,
      builder: connector.builder ?? true,
      draft: connector.draft ?? false,
      note: connector.note,
      auth: authTypes(piece).map((auth) => JSON.parse(JSON.stringify(auth))),
      blockers: blockers(assessment.piece),
      actions: listed.map((name) => {
        const action = available[name]
        return {
          name,
          displayName: action.displayName,
          description: action.description,
          props: describeProps(action.props),
          blockers: blockers(assessment.actions[name] ?? []),
          idempotent: (connector.idempotent ?? []).includes(name),
          transfer: (connector.dataTransfer ?? []).includes(name),
        }
      }),
    },
  ]
})

if (problems.length) {
  console.error(`catalog: ${problems.length} problem(s) in connector files\n- ${problems.join('\n- ')}`)
  process.exit(1)
}

writeFileSync(CATALOG_FILE, JSON.stringify(catalog, null, 2))
const blocked = catalog.filter((piece) => piece.blockers.length || piece.actions.some((action) => action.blockers.length))
console.log(`catalog: ${catalog.length} connectors, ${catalog.reduce((sum, piece) => sum + piece.actions.length, 0)} actions -> ${CATALOG_FILE}`)
for (const piece of blocked) {
  for (const reason of piece.blockers) console.log(`  blocked ${piece.name}: ${reason}`)
  for (const action of piece.actions.filter((item) => item.blockers.length)) console.log(`  blocked ${piece.name}.${action.name}: ${action.blockers.join('; ')}`)
}
