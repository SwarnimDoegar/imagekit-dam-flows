import { createHash, randomBytes } from 'node:crypto'
import type { FieldMap } from '../../dsl'
import type { OAuthApp, OAuthAppDirectory } from '../oauth-apps'
import { TokenCache } from '../token-cache'
import type { Availability, ConnectionRef, CredentialResult, PieceAuthDefinition, PieceAuthValue, SignInAuthMethod, SignInStart, StoredCredential } from '../types'
import { BaseAuthMethod, propFields } from './base'

export type TokenSet = Record<string, unknown> & { access_token: string; refresh_token?: string; expires_in?: number; token_type?: string; scope?: string }

const REFRESH_EARLY_MS = 5 * 60_000

export class SignInError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message)
  }
}

export function fillTemplate(url: string, props: Record<string, unknown>): string {
  return url.replace(/\{(\w+)\}/g, (_, key: string) => encodeURIComponent(String(props[key] ?? '')))
}

function secureUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new SignInError('The service sign-in address must use https', true)
  return parsed.toString()
}

const propsOf = (stored: StoredCredential) => (stored.props && typeof stored.props === 'object' ? (stored.props as Record<string, unknown>) : {})

abstract class OAuth2Method extends BaseAuthMethod {
  protected async requestToken(definition: PieceAuthDefinition, app: OAuthApp, props: Record<string, unknown>, params: Record<string, string>): Promise<TokenSet> {
    if (!definition.tokenUrl) throw new SignInError('The service does not say where to get tokens', true)
    const body = new URLSearchParams(params)
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
    if (definition.authorizationMethod === 'HEADER') {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(app.clientId)}:${encodeURIComponent(app.clientSecret)}`).toString('base64')}`
    } else {
      body.set('client_id', app.clientId)
      body.set('client_secret', app.clientSecret)
    }
    const response = await fetch(secureUrl(fillTemplate(definition.tokenUrl, props)), { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000) })
    const raw = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (!response.ok || typeof raw.access_token !== 'string') {
      const reason = String(raw.error_description ?? raw.error ?? raw.errors ?? 'unknown error')
      const permanent = response.status === 400 || response.status === 401 || raw.error === 'invalid_grant' || raw.error === 'invalid_client'
      throw new SignInError(`The service refused the sign-in (${response.status}): ${reason}`, permanent)
    }
    return raw as TokenSet
  }
}

export class ClientCredentialsMethod extends OAuth2Method {
  readonly id = 'oauth2-client-credentials'
  readonly label = 'Client ID and secret'
  private readonly tokens = new TokenCache<TokenSet>()

  handles(definition: PieceAuthDefinition): boolean {
    return definition.type === 'OAUTH2' && definition.grantType === 'client_credentials' && Boolean(definition.tokenUrl)
  }

  fields(definition: PieceAuthDefinition): FieldMap {
    return {
      ...propFields(definition.props),
      client_id: { type: 'text', label: 'Client ID', secret: false, required: true, max: 500 },
      client_secret: { type: 'text', label: 'Client secret', secret: true, required: true, max: 2000 },
    }
  }

  protected store(definition: PieceAuthDefinition, values: Record<string, unknown>): StoredCredential {
    const props = Object.fromEntries(Object.keys(definition.props ?? {}).filter((key) => values[key] !== undefined).map((key) => [key, values[key]]))
    return { props, client_id: values.client_id, client_secret: values.client_secret }
  }

  async unlock(definition: PieceAuthDefinition, stored: StoredCredential, connection: ConnectionRef): Promise<PieceAuthValue> {
    const props = propsOf(stored)
    const app = { clientId: String(stored.client_id ?? ''), clientSecret: String(stored.client_secret ?? '') }
    const key = `${connection.accountId}:${connection.connectionId}:${connection.version}`
    const token = await this.tokens.get(key, async () => {
      const value = await this.requestToken(definition, app, props, { grant_type: 'client_credentials' })
      return { value, expiresInSeconds: Number(value.expires_in ?? 3600) }
    })
    return { type: 'OAUTH2', access_token: token.access_token, props, data: token, client_id: stored.client_id, client_secret: stored.client_secret }
  }
}

export class AuthorizationCodeMethod extends OAuth2Method implements SignInAuthMethod {
  readonly id = 'oauth2-sign-in'
  readonly label = 'Sign in'
  protected readonly formKind = 'signIn' as const

  constructor(
    private readonly apps: OAuthAppDirectory,
    private readonly redirectUri: () => string,
  ) {
    super()
  }

  handles(definition: PieceAuthDefinition): boolean {
    return definition.type === 'OAUTH2' && Boolean(definition.authUrl) && (definition.grantType ?? 'authorization_code') === 'authorization_code'
  }

  fields(definition: PieceAuthDefinition): FieldMap {
    return propFields(definition.props)
  }

  protected title(_definition: PieceAuthDefinition, pieceName: string): string {
    return `Sign in with ${pieceName}`
  }

  availability(definition: PieceAuthDefinition, piece: string): Availability {
    return this.apps.appFor(piece, definition.authUrl)
      ? { available: true }
      : { available: false, reason: `ImageKit has not set up sign-in for this service yet. An administrator adds the service's OAuth app to the server configuration, with the redirect address ${this.redirectUri()}` }
  }

  protected store(): StoredCredential {
    throw new SignInError('This service connects through its own sign-in page', true)
  }

  private app(definition: PieceAuthDefinition, piece: string): OAuthApp {
    const app = this.apps.appFor(piece, definition.authUrl)
    if (!app) throw new SignInError('ImageKit has not set up sign-in for this service yet', true)
    return app
  }

  startSignIn(definition: PieceAuthDefinition, piece: string, props: Record<string, unknown>, redirectUri: string, state: string): SignInStart {
    const app = this.app(definition, piece)
    const url = new URL(secureUrl(fillTemplate(definition.authUrl!, props)))
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', app.clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('state', state)
    if (definition.scope?.length) url.searchParams.set('scope', definition.scope.join(' '))
    let codeVerifier: string | undefined
    if (definition.pkce) {
      codeVerifier = randomBytes(48).toString('base64url')
      const plain = definition.pkceMethod === 'plain'
      url.searchParams.set('code_challenge', plain ? codeVerifier : createHash('sha256').update(codeVerifier).digest('base64url'))
      url.searchParams.set('code_challenge_method', plain ? 'plain' : 'S256')
    }
    if (url.host === 'accounts.google.com') {
      url.searchParams.set('access_type', 'offline')
      url.searchParams.set('prompt', 'consent')
    } else if (definition.prompt && definition.prompt !== 'omit') {
      url.searchParams.set('prompt', definition.prompt)
    }
    for (const [key, value] of Object.entries(definition.extra ?? {})) url.searchParams.set(key, value)
    return { authorizeUrl: url.toString(), codeVerifier }
  }

  async completeSignIn(definition: PieceAuthDefinition, piece: string, props: Record<string, unknown>, code: string, redirectUri: string, codeVerifier?: string): Promise<CredentialResult> {
    const tokens = await this.requestToken(definition, this.app(definition, piece), props, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    })
    return this.credential(props, tokens)
  }

  async refresh(definition: PieceAuthDefinition, stored: StoredCredential, piece: string): Promise<CredentialResult> {
    if (!stored.refresh_token) throw new SignInError('This account has no refresh token. Sign in again.', true)
    const props = propsOf(stored)
    const tokens = await this.requestToken(definition, this.app(definition, piece), props, { grant_type: 'refresh_token', refresh_token: String(stored.refresh_token) })
    return this.credential(props, { ...tokens, refresh_token: tokens.refresh_token ?? String(stored.refresh_token) })
  }

  async unlock(_definition: PieceAuthDefinition, stored: StoredCredential): Promise<PieceAuthValue> {
    return { ...stored, type: 'OAUTH2' }
  }

  private credential(props: Record<string, unknown>, tokens: TokenSet): CredentialResult {
    const expiresAt = tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : undefined
    const value: StoredCredential = {
      grant: 'authorization_code',
      props,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: tokens.token_type,
      scope: tokens.scope,
      expires_at: expiresAt,
      data: tokens,
    }
    const refreshAfter = expiresAt && tokens.refresh_token ? new Date(expiresAt - REFRESH_EARLY_MS).toISOString() : undefined
    return { value, refreshAfter }
  }
}
