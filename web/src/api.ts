export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const API_BASE = `${import.meta.env.BASE_URL.replace(/app\/$/, '')}api`

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  const data = text ? JSON.parse(text) : undefined
  if (!response.ok) {
    throw new ApiError(response.status, data?.error ?? `HTTP ${response.status}`)
  }
  return data as T
}

export const fileUrl = (ref: string) => `${API_BASE}/v1/files?ref=${encodeURIComponent(ref)}`
