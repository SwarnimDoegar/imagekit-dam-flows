import { config } from '../shared/config'
import type { AuthForm } from '../dsl'
import { BasicAuthMethod } from './methods/basic-auth'
import { CustomFieldsMethod } from './methods/custom-fields'
import { AuthorizationCodeMethod, ClientCredentialsMethod } from './methods/oauth2'
import { SecretTextMethod } from './methods/secret-text'
import { FileOAuthAppDirectory, type OAuthAppDirectory } from './oauth-apps'
import { isSignIn, type AuthMethod, type PieceAuthDefinition, type SignInAuthMethod } from './types'

export type ResolvedAuth = { method: AuthMethod; definition: PieceAuthDefinition }

export type ConnectionAuthRef = { method?: string; authType: string }

export class AuthRegistry {
  private readonly methods: AuthMethod[]

  constructor(methods: AuthMethod[]) {
    this.methods = methods
  }

  register(method: AuthMethod): this {
    this.methods.push(method)
    return this
  }

  byId(id: string): AuthMethod | undefined {
    return this.methods.find((method) => method.id === id)
  }

  forDefinition(definition: PieceAuthDefinition): AuthMethod | undefined {
    return this.methods.find((method) => method.handles(definition))
  }

  supported(definitions: PieceAuthDefinition[]): ResolvedAuth[] {
    return definitions.flatMap((definition) => {
      const method = this.forDefinition(definition)
      return method ? [{ method, definition }] : []
    })
  }

  resolve(definitions: PieceAuthDefinition[], methodId: string): ResolvedAuth | undefined {
    return this.supported(definitions).find((resolved) => resolved.method.id === methodId)
  }

  forConnection(definitions: PieceAuthDefinition[], connection: ConnectionAuthRef, stored?: Record<string, unknown>): ResolvedAuth {
    const methodId = connection.method ?? legacyMethodId(connection.authType, stored)
    const resolved = methodId ? this.resolve(definitions, methodId) : undefined
    if (!resolved) throw new Error("DAM Flows cannot sign in with this account's sign-in method any more. Connect the account again.")
    return resolved
  }

  signIn(definitions: PieceAuthDefinition[]): { method: SignInAuthMethod; definition: PieceAuthDefinition } | undefined {
    const resolved = this.supported(definitions).find((candidate) => isSignIn(candidate.method))
    return resolved ? { method: resolved.method as SignInAuthMethod, definition: resolved.definition } : undefined
  }

  needsConnection(definitions: PieceAuthDefinition[]): boolean {
    return this.supported(definitions).length > 0 && definitions.some((definition) => definition.required !== false)
  }

  forms(piece: { name: string; displayName: string }, definitions: PieceAuthDefinition[]): AuthForm[] {
    return this.supported(definitions)
      .map(({ method, definition }) => method.describe(definition, piece))
      .sort((left, right) => Number(right.kind === 'signIn') - Number(left.kind === 'signIn'))
  }
}

export function legacyMethodId(authType: string, stored?: Record<string, unknown>): string | undefined {
  switch (authType) {
    case 'SECRET_TEXT':
      return 'secret-text'
    case 'BASIC_AUTH':
      return 'basic-auth'
    case 'CUSTOM_AUTH':
      return 'custom-fields'
    case 'OAUTH2':
      return stored?.grant === 'authorization_code' ? 'oauth2-sign-in' : stored ? 'oauth2-client-credentials' : undefined
    default:
      return undefined
  }
}

export const oauthRedirectUri = () => `${config.publicApiUrl()}/oauth/callback`

export const oauthApps: OAuthAppDirectory = new FileOAuthAppDirectory(() => process.env.OAUTH_APPS_FILE ?? '/config/oauth-apps.json')

export const authMethods = new AuthRegistry([
  new SecretTextMethod(),
  new BasicAuthMethod(),
  new CustomFieldsMethod(),
  new ClientCredentialsMethod(),
  new AuthorizationCodeMethod(oauthApps, oauthRedirectUri),
])
