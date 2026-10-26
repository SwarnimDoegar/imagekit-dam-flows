import type { FieldMap } from './fields'

export type AuthFormKind = 'form' | 'signIn'

export type AuthForm = {
  method: string
  label: string
  kind: AuthFormKind
  description?: string
  fields: FieldMap
  available: boolean
  unavailableReason?: string
}

export const OAUTH_RESULT_MESSAGE = 'dam-flows-oauth'

export type OAuthResultMessage = { type: typeof OAUTH_RESULT_MESSAGE; ok: boolean; message: string }
