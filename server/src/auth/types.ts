import type { AuthForm, FieldMap } from '../dsl'
import type { AnyAuth } from '../runner/piece-registry'

export type PieceAuthDefinition = AnyAuth

export type StoredCredential = Record<string, unknown>

export type PieceAuthValue = Record<string, unknown> & { type: string }

export type ConnectionRef = { accountId: string; connectionId: string; version: number }

export type CredentialResult = { value: StoredCredential; refreshAfter?: string }

export type Availability = { available: true } | { available: false; reason: string }

export interface AuthMethod {
  readonly id: string
  readonly label: string
  handles(definition: PieceAuthDefinition): boolean
  fields(definition: PieceAuthDefinition): FieldMap
  availability(definition: PieceAuthDefinition, piece: string): Availability
  describe(definition: PieceAuthDefinition, piece: { name: string; displayName: string }): AuthForm
  connect(definition: PieceAuthDefinition, values: Record<string, unknown>): CredentialResult
  unlock(definition: PieceAuthDefinition, stored: StoredCredential, connection: ConnectionRef): Promise<PieceAuthValue>
  publicFields(definition: PieceAuthDefinition): string[]
}

export interface RefreshableAuthMethod extends AuthMethod {
  refresh(definition: PieceAuthDefinition, stored: StoredCredential, piece: string): Promise<CredentialResult>
}

export type SignInStart = { authorizeUrl: string; codeVerifier?: string }

export interface SignInAuthMethod extends RefreshableAuthMethod {
  startSignIn(definition: PieceAuthDefinition, piece: string, props: Record<string, unknown>, redirectUri: string, state: string): SignInStart
  completeSignIn(definition: PieceAuthDefinition, piece: string, props: Record<string, unknown>, code: string, redirectUri: string, codeVerifier?: string): Promise<CredentialResult>
}

export const isRefreshable = (method: AuthMethod): method is RefreshableAuthMethod => typeof (method as RefreshableAuthMethod).refresh === 'function'

export const isSignIn = (method: AuthMethod): method is SignInAuthMethod => typeof (method as SignInAuthMethod).startSignIn === 'function'
