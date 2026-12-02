import { createAction, PieceAuth, Property } from '@activepieces/pieces-framework'
import { fetch, type Dispatcher } from 'undici'
import { readLimited, toApFile } from '../ap-context'

const OPENROUTER_API = 'https://openrouter.ai/api/v1'
const MAX_INPUT_IMAGES = 8
const MAX_INPUT_BYTES = 50 * 1024 * 1024
const MAX_RESPONSE_BYTES = 100 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 110_000

const IMAGE_TYPES: { mime: string; extension: string; matches: (data: Buffer) => boolean }[] = [
  { mime: 'image/png', extension: 'png', matches: (data) => data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', extension: 'jpg', matches: (data) => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  { mime: 'image/webp', extension: 'webp', matches: (data) => data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' },
  { mime: 'image/gif', extension: 'gif', matches: (data) => data.subarray(0, 4).toString('latin1') === 'GIF8' },
]

const imageTypeOf = (data: Buffer) => IMAGE_TYPES.find((type) => type.matches(data))

export type ImageGenerationRequest = {
  apiKey: string
  model: string
  prompt: string
  images: unknown
  accountId: string
  writeFile: (file: { fileName: string; data: Buffer }) => Promise<string>
}

export type ImageGenerationOutput = { image: string; images: string[]; text: string; model: string }

type Completion = {
  model?: string
  error?: { message?: string }
  choices?: { error?: { message?: string }; message?: { content?: unknown; images?: { image_url?: { url?: string } }[] } }[]
}

type ModelList = { data?: { id: string; name?: string; architecture?: { input_modalities?: string[]; output_modalities?: string[] } }[] }

function imageInputs(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value]
  return list
    .map((item) => (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string' ? (item as { url: string }).url : item))
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
}

async function encodeImages(values: string[], accountId: string) {
  if (values.length > MAX_INPUT_IMAGES) throw new Error(`Send at most ${MAX_INPUT_IMAGES} images, got ${values.length}`)
  let total = 0
  const parts: { type: 'image_url'; image_url: { url: string } }[] = []
  for (const [index, value] of values.entries()) {
    const file = await toApFile(value, accountId)
    const type = imageTypeOf(file.data)
    if (!type) throw new Error(`Image ${index + 1} is not a PNG, JPEG, WebP or GIF file`)
    total += file.data.length
    if (total > MAX_INPUT_BYTES) throw new Error(`The images add up to more than ${MAX_INPUT_BYTES / 1024 / 1024} MB`)
    parts.push({ type: 'image_url', image_url: { url: `data:${type.mime};base64,${file.data.toString('base64')}` } })
  }
  return parts
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('')
    .trim()
}

async function readJson(response: Awaited<ReturnType<typeof fetch>>): Promise<Completion> {
  const raw = (await readLimited(response, MAX_RESPONSE_BYTES)).toString('utf8')
  try {
    return JSON.parse(raw) as Completion
  } catch {
    return { error: { message: raw.slice(0, 300) || 'an empty response' } }
  }
}

export async function generateImages(request: ImageGenerationRequest, transport: { baseUrl: string; dispatcher?: Dispatcher }): Promise<ImageGenerationOutput> {
  const images = await encodeImages(imageInputs(request.images), request.accountId)
  let response: Awaited<ReturnType<typeof fetch>>
  try {
    response = await fetch(`${transport.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${request.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: request.model, modalities: ['image', 'text'], messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }, ...images] }] }),
      dispatcher: transport.dispatcher,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw new Error(`OpenRouter did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`)
    throw error
  }
  const body = await readJson(response)
  const choice = body.choices?.[0]
  const problem = body.error?.message ?? choice?.error?.message
  if (!response.ok || problem) throw new Error(`OpenRouter ${response.ok ? 'reported an error' : `returned HTTP ${response.status}`}: ${problem ?? 'no details'}`)
  const text = messageText(choice?.message?.content)
  const urls = (choice?.message?.images ?? []).map((image) => image.image_url?.url).filter((url): url is string => typeof url === 'string' && url !== '')
  if (urls.length === 0) throw new Error(`${request.model} returned no image${text ? `. Its reply: ${text.slice(0, 300)}` : ''}`)
  const refs: string[] = []
  for (const [index, url] of urls.entries()) {
    const file = await toApFile(url, request.accountId)
    const type = imageTypeOf(file.data)
    if (!type) throw new Error(`${request.model} returned image ${index + 1} in a format other than PNG, JPEG, WebP or GIF`)
    refs.push(await request.writeFile({ fileName: `image-${index + 1}.${type.extension}`, data: file.data }))
  }
  return { image: refs[0], images: refs, text, model: body.model ?? request.model }
}

const openRouterAuth = PieceAuth.SecretText({ displayName: 'API Key', required: true })

export const generateImageAction = createAction({
  auth: openRouterAuth,
  name: 'generate_image',
  displayName: 'Generate image',
  description: 'Sends a prompt and images to an OpenRouter model that reads and creates images, and saves the images it returns as files for later steps.',
  props: {
    model: Property.Dropdown({
      auth: openRouterAuth,
      displayName: 'Model',
      description: 'Models that accept and return images.',
      required: true,
      refreshers: [],
      options: async ({ auth }) => {
        if (!auth) return { disabled: true, options: [], placeholder: 'Connect your OpenRouter account first' }
        const response = await fetch(`${OPENROUTER_API}/models`, { headers: { authorization: `Bearer ${auth.secret_text}` }, signal: AbortSignal.timeout(20_000) })
        if (!response.ok) return { disabled: true, options: [], placeholder: 'Could not load models. Check the API key and try again.' }
        const models = ((await response.json()) as ModelList).data ?? []
        const options = models
          .filter((model) => !model.id.startsWith('openrouter/') && model.architecture?.input_modalities?.includes('image') && model.architecture?.output_modalities?.includes('image'))
          .map((model) => ({ label: model.name ? `${model.name} (${model.id})` : model.id, value: model.id }))
        return { disabled: false, options }
      },
    }),
    prompt: Property.LongText({ displayName: 'Prompt', description: 'What to create or change.', required: true }),
    images: Property.Array({
      displayName: 'Images',
      description: `Up to ${MAX_INPUT_IMAGES} PNG, JPEG, WebP or GIF images: a file from the trigger or an earlier step, or an https link. Leave empty to create an image from the prompt alone.`,
      required: false,
    }),
  },
  async run({ auth, propsValue, files, project }) {
    return generateImages(
      { apiKey: auth.secret_text, model: propsValue.model, prompt: propsValue.prompt, images: propsValue.images, accountId: project.id, writeFile: (file) => files.write(file) },
      { baseUrl: OPENROUTER_API },
    )
  },
})
