import type Redis from 'ioredis'

const SCRIPT = `
local nowParts = redis.call('TIME')
local now = tonumber(nowParts[1]) * 1000 + tonumber(nowParts[2]) / 1000
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'last')
local tokens = tonumber(state[1]) or burst
local last = tonumber(state[2]) or now
tokens = math.min(burst, tokens + math.max(0, now - last) * rate / 1000)
local wait = 0
if tokens >= 1 then
  tokens = tokens - 1
else
  wait = math.ceil((1 - tokens) * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'last', now)
redis.call('PEXPIRE', KEYS[1], math.max(1000, math.ceil(burst * 1000 / rate) * 2))
return wait
`

export async function acquireToken(redis: Redis, key: string, ratePerSecond: number, burst: number): Promise<number> {
  if (!key.startsWith('damflows:bucket:')) throw new Error('Invalid bucket key')
  if (!(ratePerSecond > 0) || !(burst >= 1)) throw new Error('Invalid bucket rate or burst')
  return Number(await redis.eval(SCRIPT, 1, key, ratePerSecond, burst))
}

const VISIBLE_WAIT_MS = 1000

export async function takeTokens(redis: Redis, buckets: { key: string; ratePerSecond: number; burst: number }[], maxWaitMs: number, onWait?: (waitMs: number) => Promise<void>): Promise<{ waitedMs: number }> {
  const started = Date.now()
  for (const bucket of buckets) {
    while (true) {
      const wait = await acquireToken(redis, bucket.key, bucket.ratePerSecond, bucket.burst)
      if (wait === 0) break
      if (Date.now() - started + wait > maxWaitMs) throw new Error('Outbound rate limit wait exceeded')
      if (onWait && wait >= VISIBLE_WAIT_MS) await onWait(wait)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  return { waitedMs: Date.now() - started }
}

export function simulateBucket(events: number[], ratePerSecond: number, burst: number): number[] {
  if (!(ratePerSecond > 0) || !(burst >= 1)) throw new Error('Invalid bucket rate or burst')
  let tokens = burst
  let last: number | undefined
  return events.map((now) => {
    tokens = Math.min(burst, tokens + Math.max(0, now - (last ?? now)) * ratePerSecond / 1000)
    last = now
    if (tokens >= 1) {
      tokens -= 1
      return 0
    }
    return Math.ceil((1 - tokens) * 1000 / ratePerSecond)
  })
}
