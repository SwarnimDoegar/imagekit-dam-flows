import { authMethods } from '../auth'
import type { AuthForm } from '../dsl'
import { exposedCatalog, findExposedPiece, type CatalogProp, type ExposedPiece } from '../shared/catalog'

export type BuilderAction = { name: string; displayName: string; description: string; props: Record<string, CatalogProp>; unverified: boolean }

export type BuilderPiece = {
  name: string
  section: string
  displayName: string
  description?: string
  logoUrl?: string
  needsConnection: boolean
  auth: AuthForm[]
  actions: BuilderAction[]
}

function toBuilderPiece(piece: ExposedPiece): BuilderPiece {
  return {
    name: piece.name,
    section: piece.section,
    displayName: piece.displayName,
    description: piece.description,
    logoUrl: piece.logoUrl,
    needsConnection: authMethods.needsConnection(piece.auth),
    auth: authMethods.forms(piece, piece.auth),
    actions: piece.actions.map(({ name, displayName, description, props, unverified }) => ({ name, displayName, description, props, unverified })),
  }
}

export function builderCatalog(): BuilderPiece[] {
  return exposedCatalog()
    .filter((piece) => piece.builder)
    .map(toBuilderPiece)
}

export { findExposedPiece }
