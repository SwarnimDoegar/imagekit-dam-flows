import { config } from '../shared/config'

export type QueueFamily = 'event' | 'ondemand' | 'background'

export const QUEUE_PREFIX: Record<QueueFamily, string> = { event: 'flows', ondemand: 'flows-ondemand', background: 'flows-background' }

const FAMILIES: QueueFamily[] = ['event', 'ondemand', 'background']

export function fnv1a64(text: string): bigint {
  let hash = 0xcbf29ce484222325n
  for (const char of text) {
    hash ^= BigInt(char.codePointAt(0) ?? 0)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash
}

export function jumpHash(key: bigint, buckets: number): number {
  let b = -1n
  let j = 0n
  while (j < BigInt(buckets)) {
    b = j
    key = (key * 2862933555777941757n + 1n) & 0xffffffffffffffffn
    j = BigInt(Math.floor(Number(b + 1n) * (2147483648 / Number((key >> 33n) + 1n))))
  }
  return Number(b)
}

export const shardOf = (accountId: string, shards: number) => (shards <= 1 ? 0 : jumpHash(fnv1a64(accountId), shards))

export const queueName = (family: QueueFamily, shard: number) => `${QUEUE_PREFIX[family]}-${shard}`

export function queueFor(family: QueueFamily, accountId: string): string {
  return queueName(family, shardOf(accountId, config.shards()[family]))
}

export function parseQueue(name: string): { family: QueueFamily; shard: number } | undefined {
  for (const family of [...FAMILIES].sort((left, right) => QUEUE_PREFIX[right].length - QUEUE_PREFIX[left].length)) {
    const prefix = `${QUEUE_PREFIX[family]}-`
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) {
      return { family, shard: Number(name.slice(prefix.length)) }
    }
  }
  return undefined
}

export type QueueSpec = { family: QueueFamily; shard: number; name: string; activities: number; workflows: number }

export function allQueues(): QueueSpec[] {
  const shards = config.shards()
  const slots = config.slots()
  const queues: QueueSpec[] = []
  for (const family of FAMILIES) {
    for (let shard = 0; shard < shards[family]; shard++) {
      queues.push({
        family,
        shard,
        name: queueName(family, shard),
        activities: Math.max(1, Math.floor(slots[family].activities / shards[family])),
        workflows: Math.max(1, Math.floor(slots[family].workflows / shards[family])),
      })
    }
  }
  return queues
}

export function polledQueues(): QueueSpec[] {
  const wanted = config.pollQueues()
  const queues = allQueues()
  if (!wanted) return queues
  const unknown = wanted.filter((name) => !queues.some((queue) => queue.name === name))
  if (unknown.length) throw new Error(`POLL_QUEUES names queues that do not exist with the configured shard counts: ${unknown.join(', ')}`)
  return queues.filter((queue) => wanted.includes(queue.name))
}
