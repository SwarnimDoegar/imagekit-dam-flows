import { createHmac } from 'node:crypto'

import { directFetch } from '../../../shared/http'
import { flowMarker, flowMarkerHeaders } from '../../flow-marker'

const OVERRIDE_BASE = process.env.IMAGEKIT_API_BASE?.trim().replace(/\/+$/, '')
export const API_BASE = OVERRIDE_BASE || 'https://api.imagekit.io'
export const UPLOAD_URL = process.env.IMAGEKIT_UPLOAD_URL?.trim() || 'https://upload.imagekit.io/api/v1/files/upload'
const API_HOST = new URL(API_BASE).host
const firstPartyFetch = (url: URL | string, init: RequestInit) => (OVERRIDE_BASE ? directFetch(url, init) : fetch(url, init))

export type ImageKitAuth = { privateKey: string; urlEndpoint: string }

export type ImageKitFile = {
  fileId: string
  name: string
  filePath: string
  url: string
  fileType?: string
  tags?: string[] | null
  AITags?: { name: string; confidence: number; source: string }[] | null
  customMetadata?: Record<string, unknown>
  description?: string
  extensionStatus?: Record<string, string>
  [key: string]: unknown
}

export function readAuth(auth: unknown): ImageKitAuth {
  const props = ((auth as { props?: Record<string, unknown> } | undefined)?.props ?? auth ?? {}) as Record<string, unknown>
  const privateKey = String(props.privateKey ?? '').trim()
  const urlEndpoint = String(props.urlEndpoint ?? '').trim().replace(/\/+$/, '')
  if (!privateKey) throw new Error('The ImageKit account has no private API key')
  if (!/^https:\/\//.test(urlEndpoint)) throw new Error('The ImageKit account needs a URL endpoint such as https://ik.imagekit.io/your_imagekit_id')
  return { privateKey, urlEndpoint }
}

const authorization = (auth: ImageKitAuth) => `Basic ${Buffer.from(`${auth.privateKey}:`).toString('base64')}`

export class ImageKitError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function parse(response: Response): Promise<unknown> {
  const text = await response.text()
  let data: unknown = text
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = text
  }
  if (!response.ok) {
    const message = (data as { message?: string } | undefined)?.message ?? (typeof data === 'string' ? data.slice(0, 300) : `HTTP ${response.status}`)
    throw new ImageKitError(response.status, `ImageKit API error ${response.status}: ${message}`)
  }
  return data
}

export async function api<T>(auth: ImageKitAuth, method: string, path: string, options: { query?: Record<string, unknown>; body?: unknown } = {}): Promise<T> {
  const url = new URL(path.startsWith('http') ? path : `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`)
  if ((url.protocol !== 'https:' && !OVERRIDE_BASE) || url.host !== API_HOST || url.username || url.password) throw new Error(`Only ${API_BASE} can be called`)
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
  }
  const response = await firstPartyFetch(url, {
    method,
    redirect: 'error',
    headers: { authorization: authorization(auth), ...flowMarkerHeaders(), ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  return (await parse(response)) as T
}

export type UploadOptions = {
  file: string | Blob
  fileName: string
  folder?: string
  tags?: string[]
  customMetadata?: Record<string, unknown>
  description?: string
  useUniqueFileName?: boolean
  overwriteFile?: boolean
  preTransformation?: string
  extensions?: unknown[]
  preserveOnOverwrite?: boolean
}

export async function upload(auth: ImageKitAuth, options: UploadOptions): Promise<ImageKitFile> {
  const form = new FormData()
  form.set('file', options.file)
  form.set('fileName', options.fileName)
  if (options.folder) form.set('folder', options.folder)
  if (options.tags?.length) form.set('tags', options.tags.join(','))
  if (options.customMetadata && Object.keys(options.customMetadata).length) form.set('customMetadata', JSON.stringify(options.customMetadata))
  if (options.description) form.set('description', options.description)
  form.set('useUniqueFileName', String(options.useUniqueFileName ?? true))
  if (options.overwriteFile !== undefined) form.set('overwriteFile', String(options.overwriteFile))
  if (options.preTransformation) form.set('transformation', JSON.stringify({ pre: options.preTransformation }))
  if (options.extensions?.length) form.set('extensions', JSON.stringify(options.extensions))
  if (options.preserveOnOverwrite) {
    form.set('overwriteTags', 'false')
    form.set('overwriteCustomMetadata', 'false')
    form.set('overwriteAITags', 'false')
  }
  const response = await firstPartyFetch(UPLOAD_URL, { method: 'POST', headers: { authorization: authorization(auth), ...flowMarkerHeaders() }, body: form })
  return (await parse(response)) as ImageKitFile
}

export const getFile = (auth: ImageKitAuth, fileId: string) => api<ImageKitFile>(auth, 'GET', `/v1/files/${encodeURIComponent(requireId(fileId))}/details`)

export function requireId(fileId: unknown): string {
  const id = String(fileId ?? '').trim()
  if (!id) throw new Error('A file ID is required. Use "File › fileId" from the trigger or an earlier step.')
  return id
}

export function folderOf(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index <= 0 ? '/' : filePath.slice(0, index + 1)
}

export function normalizeFolder(folder: unknown): string {
  const raw = String(folder ?? '').trim()
  return raw ? `/${raw.replace(/^\/+|\/+$/g, '')}/`.replace('//', '/') : '/'
}

export function withTransformation(url: string, transformation: string): string {
  if (!transformation) return url
  const parsed = new URL(url)
  const existing = parsed.searchParams.get('tr')
  parsed.searchParams.set('tr', existing ? `${existing}:${transformation}` : transformation)
  return parsed.toString().replace(/%2C/gi, ',').replace(/%3A/gi, ':')
}

export function signUrl(auth: ImageKitAuth, url: string, expireSeconds: number): string {
  const endpoint = `${auth.urlEndpoint}/`
  if (!url.startsWith(endpoint)) return url
  const expires = Math.floor(Date.now() / 1000) + Math.max(60, expireSeconds)
  const signature = createHmac('sha1', auth.privateKey).update(url.slice(endpoint.length) + expires).digest('hex')
  const signed = new URL(url)
  signed.searchParams.set('ik-t', String(expires))
  signed.searchParams.set('ik-s', signature)
  return signed.toString().replace(/%2C/gi, ',').replace(/%3A/gi, ':')
}

export const encodePrompt = (text: string) => encodeURIComponent(Buffer.from(text, 'utf8').toString('base64'))

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function polling<T>(poll: (pause: (ms: number) => Promise<void>) => Promise<T>): Promise<T> {
  const marker = flowMarker.getStore()
  let paused = false
  try {
    return await poll(async (ms) => {
      if (!paused) {
        paused = true
        await marker?.onPoll?.(true)
      }
      await sleep(ms)
    })
  } finally {
    if (paused) await marker?.onPoll?.(false)
  }
}

export async function waitForUrl(url: string, timeoutSeconds: number): Promise<{ ready: boolean; contentType?: string; bytes?: number }> {
  const deadline = Date.now() + timeoutSeconds * 1000
  return polling(async (pause) => {
    for (;;) {
      const response = await fetch(url)
      const intermediate = response.headers.get('is-intermediate-response') === 'true'
      const body = await response.arrayBuffer()
      if (!response.ok) {
        throw new Error(`ImageKit could not produce ${url.split('?')[0]}: HTTP ${response.status}`)
      }
      if (!intermediate) return { ready: true, contentType: response.headers.get('content-type') ?? undefined, bytes: body.byteLength }
      if (Date.now() > deadline) return { ready: false }
      await pause(4000)
    }
  })
}

export async function waitForExtension(auth: ImageKitAuth, fileId: string, extension: string, timeoutSeconds: number): Promise<{ status: string; file: ImageKitFile }> {
  const deadline = Date.now() + timeoutSeconds * 1000
  return polling(async (pause) => {
    for (;;) {
      const file = await getFile(auth, fileId)
      const status = file.extensionStatus?.[extension] ?? 'success'
      if (status !== 'pending' || Date.now() > deadline) return { status, file }
      await pause(3000)
    }
  })
}

export async function listCustomMetadataFields(auth: ImageKitAuth): Promise<{ name: string; label: string; schema?: { type?: string } }[]> {
  return api(auth, 'GET', '/v1/customMetadataFields')
}

export async function withFilePath<T>(auth: ImageKitAuth, fileId: string, use: (file: ImageKitFile) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const file = await getFile(auth, fileId)
    try {
      return await use(file)
    } catch (error) {
      if (!(error instanceof ImageKitError) || error.status !== 404 || attempt >= 4) throw error
      await sleep(2000 * attempt)
    }
  }
}

export async function findInFolder(auth: ImageKitAuth, folder: string, name: string, timeoutSeconds = 45): Promise<ImageKitFile | undefined> {
  const deadline = Date.now() + timeoutSeconds * 1000
  for (;;) {
    const files = await api<ImageKitFile[]>(auth, 'GET', '/v1/files', { query: { path: folder, type: 'file', searchQuery: `name = ${JSON.stringify(name)}`, limit: 5 } })
    const match = files.find((file) => file.name === name && file.filePath === `${folder}${name}`)
    if (match || Date.now() > deadline) return match
    await sleep(2000)
  }
}
