import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type AnyProp = {
  type: string
  displayName?: string
  description?: string
  required?: boolean
  defaultValue?: unknown
  options?: { options?: { label: string; value: unknown }[] }
  properties?: Record<string, AnyProp>
  refreshers?: string[]
}

export type AnyAction = {
  name: string
  displayName: string
  description: string
  props: Record<string, AnyProp>
  run: (ctx: unknown) => Promise<unknown>
}

export type AnyAuth = {
  type: string
  displayName?: string
  description?: string
  required?: boolean
  props?: Record<string, AnyProp>
  authUrl?: string
  tokenUrl?: string
  scope?: string[]
  grantType?: string
  pkce?: boolean
  pkceMethod?: string
  authorizationMethod?: string
  extra?: Record<string, string>
  prompt?: string
}

export type AnyPiece = {
  displayName: string
  description?: string
  logoUrl?: string
  auth?: AnyAuth | AnyAuth[]
  actions: () => Record<string, AnyAction>
  triggers?: () => Record<string, unknown>
}

const PACKAGE_PREFIX = '@activepieces/piece-'

const CUSTOM_PIECES: Record<string, () => AnyPiece> = {
  'echo-auth': () => require('./custom-pieces/echo-auth').echoAuthPiece,
  imagekit: () => require('./custom-pieces/imagekit').imagekitPiece,
  akeneo: () => require('./custom-pieces/akeneo').akeneoPiece,
}

const EXTRA_ACTIONS: Record<string, () => AnyAction[]> = {
  'open-router': () => [require('./custom-pieces/open-router').generateImageAction],
}

function withExtraActions(pieceName: string, piece: AnyPiece): AnyPiece {
  const extra = EXTRA_ACTIONS[pieceName]
  if (!extra) return piece
  const added = Object.fromEntries(extra().map((action) => [action.name, action]))
  return Object.assign(Object.create(Object.getPrototypeOf(piece)) as AnyPiece, piece, { actions: () => ({ ...piece.actions(), ...added }) })
}

export function packageNameFor(pieceName: string): string | undefined {
  return CUSTOM_PIECES[pieceName] ? undefined : `${PACKAGE_PREFIX}${pieceName}`
}

let discovered: string[] | undefined

function discoverInstalled(): string[] {
  if (!discovered) {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    discovered = Object.keys(manifest.dependencies ?? {})
      .filter((name) => name.startsWith(PACKAGE_PREFIX))
      .map((name) => name.slice(PACKAGE_PREFIX.length))
      .sort()
  }
  return discovered
}

function loadPackage(pieceName: string): AnyPiece {
  const exports = require(`${PACKAGE_PREFIX}${pieceName}`) as Record<string, unknown>
  const piece = Object.values(exports).find(
    (value): value is AnyPiece => value !== null && typeof value === 'object' && typeof (value as AnyPiece).actions === 'function' && typeof (value as AnyPiece).displayName === 'string',
  )
  if (!piece) {
    throw new Error(`Package ${PACKAGE_PREFIX}${pieceName} exports no piece`)
  }
  return piece
}

const cache = new Map<string, AnyPiece>()

export function getPiece(pieceName: string): AnyPiece {
  const cached = cache.get(pieceName)
  if (cached) {
    return cached
  }
  let piece: AnyPiece
  if (CUSTOM_PIECES[pieceName]) {
    piece = CUSTOM_PIECES[pieceName]()
  } else if (discoverInstalled().includes(pieceName)) {
    piece = withExtraActions(pieceName, loadPackage(pieceName))
  } else {
    throw new Error(`Unknown piece "${pieceName}"`)
  }
  cache.set(pieceName, piece)
  return piece
}

export function getAction(pieceName: string, actionName: string): AnyAction {
  const action = getPiece(pieceName).actions()[actionName]
  if (!action) {
    throw new Error(`Piece "${pieceName}" has no action "${actionName}"`)
  }
  return action
}

export function installedPieces(): string[] {
  return [...discoverInstalled(), ...Object.keys(CUSTOM_PIECES)]
}

export function authTypes(piece: AnyPiece): AnyAuth[] {
  if (!piece.auth) {
    return []
  }
  return (Array.isArray(piece.auth) ? piece.auth : [piece.auth]).filter((auth) => auth && auth.type)
}
