import { createHash } from 'node:crypto'

type Entry<T> = { value: T; expiresAt: number }

export type Fetched<T> = { value: T; expiresInSeconds?: number }

export class TokenCache<T> {
  private readonly entries = new Map<string, Entry<T>>()
  private readonly pending = new Map<string, Promise<T>>()

  constructor(
    private readonly earlySeconds = 120,
    private readonly maxEntries = 10_000,
  ) {}

  async get(key: string, fetch: () => Promise<Fetched<T>>): Promise<T> {
    const cached = this.entries.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const inFlight = this.pending.get(key)
    if (inFlight) return inFlight
    const loading = fetch()
      .then(({ value, expiresInSeconds }) => {
        const lifetime = Math.max((expiresInSeconds ?? 3600) - this.earlySeconds, 30)
        this.remember(key, { value, expiresAt: Date.now() + lifetime * 1000 })
        return value
      })
      .finally(() => this.pending.delete(key))
    this.pending.set(key, loading)
    return loading
  }

  forget(key: string): void {
    this.entries.delete(key)
  }

  private remember(key: string, entry: Entry<T>): void {
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, entry)
  }
}

export function fingerprint(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
