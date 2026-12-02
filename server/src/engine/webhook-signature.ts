import { createHmac, timingSafeEqual } from 'crypto'

export function signWebhookBody(rawBody: Buffer, secret: string, nowSeconds: number): string {
  const timestamp = Math.floor(nowSeconds)
  const digest = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
  return `t=${timestamp},v1=${digest}`
}

export function verifyWebhookSignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, secret: string, nowMs: number): { ok: true } | { ok: false; reason: string } {
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-signature')?.[1]
  const header = Array.isArray(value) ? value[0] : value
  if (!header) return { ok: false, reason: 'Missing signature' }
  const match = /^t=(\d+),v1=([a-fA-F0-9]{64})$/.exec(header)
  if (!match) return { ok: false, reason: 'Malformed signature' }
  const timestamp = Number(match[1])
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowMs / 1000 - timestamp) > 300) return { ok: false, reason: 'Signature timestamp outside tolerance' }
  const expected = Buffer.from(signWebhookBody(rawBody, secret, timestamp).split('v1=')[1], 'hex')
  const supplied = Buffer.from(match[2], 'hex')
  return timingSafeEqual(expected, supplied) ? { ok: true } : { ok: false, reason: 'Invalid signature' }
}
