import { config } from './config'
import { directFetch } from './http'
import { inFolder, MAX_SEARCH_RESULTS, type MediaFile, type SearchQuery } from '../dsl'

export function matchesQuery(file: MediaFile, query: SearchQuery, now = Date.now()): boolean {
  if (!inFolder(file.filePath, query.folder)) return false
  if (query.tags?.length && !query.tags.some((tag) => file.tags.includes(tag))) return false
  if (query.metadataField) {
    const value = file.customMetadata?.[query.metadataField]
    if (query.metadataValue !== undefined && query.metadataValue !== '' ? String(value) !== query.metadataValue : value === undefined || value === null || value === '') return false
  }
  if (query.uploadedWithinDays && now - Date.parse(file.createdAt) > query.uploadedWithinDays * 86_400_000) return false
  if (query.fileKinds?.length && !query.fileKinds.includes(file.fileType)) return false
  return true
}

export function toImageKitSearchQuery(query: SearchQuery): string {
  const parts: string[] = []
  if (query.tags?.length) parts.push(`tags IN [${query.tags.map((tag) => JSON.stringify(tag)).join(', ')}]`)
  if (query.metadataField) {
    parts.push(query.metadataValue ? `"customMetadata.${query.metadataField}" = ${JSON.stringify(query.metadataValue)}` : `"customMetadata.${query.metadataField}" EXISTS`)
  }
  if (query.uploadedWithinDays) parts.push(`createdAt > "${query.uploadedWithinDays}d"`)
  if (query.fileKinds?.length) parts.push(`type IN [${query.fileKinds.map((kind) => JSON.stringify(kind)).join(', ')}]`)
  return parts.join(' AND ')
}

export async function searchMedia(accountId: string, query: SearchQuery, limit: number, skip = 0): Promise<{ files: MediaFile[]; total: number }> {
  const response = await directFetch(`${config.mediaApiUrl()}/internal/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.serviceToken()}`, 'x-ik-account-id': accountId },
    body: JSON.stringify({ query, limit: Math.min(limit, MAX_SEARCH_RESULTS), skip }),
  })
  if (!response.ok) {
    throw new Error(`Media search failed: ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as { files: MediaFile[]; total: number }
}

export async function getMediaFile(accountId: string, fileId: string): Promise<MediaFile | undefined> {
  const response = await directFetch(`${config.mediaApiUrl()}/v1/files/${encodeURIComponent(fileId)}`, {
    headers: { authorization: `Bearer ${config.serviceToken()}`, 'x-ik-account-id': accountId },
  })
  if (response.status === 404) return undefined
  if (!response.ok) {
    throw new Error(`Media lookup failed: ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as MediaFile
}

export async function listMediaFiles(accountId: string): Promise<MediaFile[]> {
  const response = await directFetch(`${config.mediaApiUrl()}/v1/files`, {
    headers: { authorization: `Bearer ${config.serviceToken()}`, 'x-ik-account-id': accountId },
  })
  if (!response.ok) {
    throw new Error(`Media listing failed: ${response.status} ${await response.text()}`)
  }
  return ((await response.json()) as MediaFile[]).slice(0, 100)
}
