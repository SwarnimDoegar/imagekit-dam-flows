import { existsSync, readFileSync, statSync } from 'node:fs'

export type OAuthApp = { clientId: string; clientSecret: string }

export interface OAuthAppDirectory {
  appFor(piece: string, authUrl?: string): OAuthApp | undefined
}

const PROVIDER_ALIASES: Record<string, string> = {
  'accounts.google.com': 'google',
  'login.microsoftonline.com': 'microsoft',
  'slack.com': 'slack',
}

export function providerOf(authUrl?: string): string | undefined {
  if (!authUrl) return undefined
  const host = new URL(authUrl.replace(/\{[^}]+\}/g, 'x')).host
  return Object.entries(PROVIDER_ALIASES).find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`))?.[1]
}

export class FileOAuthAppDirectory implements OAuthAppDirectory {
  private cache: { mtimeMs: number; apps: Record<string, OAuthApp> } | undefined

  constructor(private readonly path: () => string) {}

  appFor(piece: string, authUrl?: string): OAuthApp | undefined {
    const apps = this.load()
    if (apps[piece]?.clientId && apps[piece]?.clientSecret) return apps[piece]
    const provider = providerOf(authUrl)
    return provider && apps[provider]?.clientId && apps[provider]?.clientSecret ? apps[provider] : undefined
  }

  private load(): Record<string, OAuthApp> {
    const path = this.path()
    if (!existsSync(path) || !statSync(path).isFile()) return {}
    const mtimeMs = statSync(path).mtimeMs
    if (!this.cache || this.cache.mtimeMs !== mtimeMs) {
      this.cache = { mtimeMs, apps: JSON.parse(readFileSync(path, 'utf8') || '{}') as Record<string, OAuthApp> }
    }
    return this.cache.apps
  }
}
