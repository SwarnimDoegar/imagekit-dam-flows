import { createAction, createPiece, PieceAuth, Property } from '@activepieces/pieces-framework'
import {
  api,
  encodePrompt,
  folderOf,
  getFile,
  ImageKitFile,
  listCustomMetadataFields,
  normalizeFolder,
  readAuth,
  requireId,
  signUrl,
  upload,
  waitForExtension,
  withFilePath,
  findInFolder,
  waitForUrl,
  withTransformation,
  type ImageKitAuth,
} from './client'

export const imagekitAuth = PieceAuth.CustomAuth({
  displayName: 'ImageKit account',
  description: 'Find these in the ImageKit dashboard under Developer options. The private key is stored encrypted.',
  required: true,
  props: {
    privateKey: PieceAuth.SecretText({ displayName: 'Private API key', description: 'Starts with private_', required: true }),
    urlEndpoint: Property.ShortText({ displayName: 'URL endpoint', description: 'For example https://ik.imagekit.io/your_imagekit_id', required: true }),
  },
  validate: async ({ auth }) => {
    try {
      await api(readAuth(auth), 'GET', '/v1/files', { query: { limit: 1 } })
      return { valid: true }
    } catch (error) {
      return { valid: false, error: (error as Error).message }
    }
  },
})

const WAIT_SECONDS = 100

type Props = Record<string, unknown>
type Run = (auth: ImageKitAuth, props: Props) => Promise<unknown>

function action(name: string, displayName: string, description: string, props: Record<string, unknown>, run: Run) {
  return createAction({
    auth: imagekitAuth,
    name,
    displayName,
    description,
    props: props as never,
    async run(context) {
      return run(readAuth(context.auth), (context.propsValue ?? {}) as Props)
    },
  })
}

const fileId = () => Property.ShortText({ displayName: 'File ID', description: 'Use "File › fileId" from the trigger or an earlier step.', required: true })
const waitForResult = () =>
  Property.Checkbox({ displayName: 'Wait for the result', description: `Waits up to ${WAIT_SECONDS} seconds so later steps can use the result.`, required: false, defaultValue: true })
const saveAs = () =>
  Property.StaticDropdown({
    displayName: 'Save the result',
    description: 'ImageKit applies the edit through its URL. Choose whether to also store the result in the Media Library.',
    required: true,
    defaultValue: 'new',
    options: {
      options: [
        { label: 'As a new file next to the original', value: 'new' },
        { label: 'Replace the original file (keeps a version)', value: 'replace' },
        { label: 'Do not save, only create the URL', value: 'url' },
      ],
    },
  })
const newFileName = () => Property.ShortText({ displayName: 'New file name', description: 'Only for "As a new file". Leave empty to add "-edited" to the original name.', required: false })

const metadataField = (required: boolean) =>
  Property.Dropdown({
    auth: imagekitAuth,
    displayName: 'Custom metadata field',
    required,
    refreshers: [],
    options: async ({ auth }) => {
      if (!auth) return { disabled: true, options: [], placeholder: 'Choose an ImageKit account first' }
      try {
        const fields = await listCustomMetadataFields(readAuth(auth))
        return { disabled: false, options: fields.map((field) => ({ label: field.label || field.name, value: field.name })) }
      } catch (error) {
        return { disabled: true, options: [], placeholder: (error as Error).message }
      }
    },
  })

const POSITIONS = ['center', 'top', 'bottom', 'left', 'right', 'top_left', 'top_right', 'bottom_left', 'bottom_right'].map((value) => ({
  label: value.replace('_', ' '),
  value,
}))

const text = (value: unknown) => (value === undefined || value === null ? '' : String(value).trim())
const num = (value: unknown) => (value === undefined || value === null || value === '' ? undefined : Number(value))
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(text).filter(Boolean) : text(value).split(',').map((item) => item.trim()).filter(Boolean)

function editedName(name: string, suffix: string, extension?: string): string {
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = extension ?? (dot > 0 ? name.slice(dot + 1) : '')
  return `${base}${suffix}${ext ? `.${ext}` : ''}`
}

async function applyEdit(auth: ImageKitAuth, props: Props, transformation: string, options: { extension?: string } = {}) {
  const file = await getFile(auth, requireId(props.fileId))
  const url = withTransformation(file.url, transformation)
  const fetchUrl = signUrl(auth, url, 3600)
  const ready = await waitForUrl(fetchUrl, WAIT_SECONDS)
  if (!ready.ready) {
    return { status: 'processing', url, message: 'ImageKit is still preparing this result. Open the URL later, or run the step again to save it.' }
  }
  const mode = text(props.saveAs) || 'new'
  if (mode === 'url') return { status: 'done', url, transformation }
  const replace = mode === 'replace'
  const saved = await upload(auth, {
    file: fetchUrl,
    fileName: replace ? file.name : text(props.newFileName) || editedName(file.name, '-edited', options.extension),
    folder: folderOf(file.filePath),
    useUniqueFileName: !replace,
    overwriteFile: replace,
    tags: replace ? undefined : (file.tags ?? undefined),
    customMetadata: replace ? undefined : file.customMetadata,
    preserveOnOverwrite: replace,
  })
  return { status: 'done', url, transformation, file: saved }
}

async function runExtension(auth: ImageKitAuth, props: Props, extension: Record<string, unknown>, statusKey: string) {
  const id = requireId(props.fileId)
  await api(auth, 'PATCH', `/v1/files/${encodeURIComponent(id)}/details`, { body: { extensions: [extension] } })
  if (props.waitForResult === false) return { status: 'started' }
  const { status, file } = await waitForExtension(auth, id, statusKey, WAIT_SECONDS)
  return { status, file }
}

async function generateToLibrary(auth: ImageKitAuth, props: Props, url: string, fallbackName: string) {
  const fetchUrl = signUrl(auth, url, 3600)
  const ready = await waitForUrl(fetchUrl, WAIT_SECONDS)
  if (!ready.ready) return { status: 'processing', url, message: 'ImageKit is still generating this image. Run the step again to save it.' }
  const saved = await upload(auth, { file: fetchUrl, fileName: text(props.fileName) || fallbackName, folder: normalizeFolder(props.folder), useUniqueFileName: true, tags: list(props.tags) })
  return { status: 'done', url, file: saved }
}

const mediaManagement = [
  action(
    'call_api',
    'Call any ImageKit API',
    'Calls any ImageKit API method on api.imagekit.io, for cases with no dedicated step.',
    {
      method: Property.StaticDropdown({ displayName: 'Method', required: true, options: { options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((value) => ({ label: value, value })) } }),
      path: Property.ShortText({ displayName: 'Path', description: 'For example /v1/files or /v1/files/{fileId}/versions', required: true }),
      query: Property.Object({ displayName: 'Query parameters', required: false }),
      body: Property.Json({ displayName: 'Request body', required: false }),
    },
    (auth, props) => api(auth, text(props.method), text(props.path), { query: props.query as Props, body: props.body === undefined || props.body === '' ? undefined : props.body }),
  ),
  action(
    'set_description',
    'Change description',
    'Sets the description shown in the Media Library. ImageKit has no separate display name; the description is the closest field.',
    { fileId: fileId(), description: Property.LongText({ displayName: 'Description', required: true }) },
    (auth, props) => api(auth, 'PATCH', `/v1/files/${encodeURIComponent(requireId(props.fileId))}/details`, { body: { description: text(props.description) } }),
  ),
  action(
    'get_usage',
    'Check account usage',
    'Bandwidth, storage, extension units and other usage for a date range (defaults to this month).',
    { startDate: Property.ShortText({ displayName: 'From (YYYY-MM-DD)', required: false }), endDate: Property.ShortText({ displayName: 'To (YYYY-MM-DD)', required: false }) },
    (auth, props) => {
      const now = new Date()
      const start = text(props.startDate) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10)
      const end = text(props.endDate) || now.toISOString().slice(0, 10)
      return api(auth, 'GET', '/v1/accounts/usage', { query: { startDate: start, endDate: end } })
    },
  ),
  action(
    'create_url',
    'Create file URL',
    'Builds a delivery URL for a file, optionally with a transformation and a signature. It does not check the file exists when a path is given.',
    {
      fileId: Property.ShortText({ displayName: 'File ID', description: 'Or leave empty and give a path below.', required: false }),
      filePath: Property.ShortText({ displayName: 'File path', description: 'For example /products/shoe.jpg', required: false }),
      transformation: Property.ShortText({ displayName: 'Transformation', description: 'For example w-400,h-300', required: false }),
      signed: Property.Checkbox({ displayName: 'Sign the URL', description: 'Needed for private files.', required: false }),
      expireSeconds: Property.Number({ displayName: 'Signed URL lifetime (seconds)', required: false }),
    },
    async (auth, props) => {
      const base = text(props.fileId) ? (await getFile(auth, text(props.fileId))).url : `${auth.urlEndpoint}/${text(props.filePath).replace(/^\/+/, '')}`
      if (!text(props.fileId) && !text(props.filePath)) throw new Error('Give a file ID or a file path')
      const url = withTransformation(base, text(props.transformation))
      return { url: props.signed ? signUrl(auth, url, num(props.expireSeconds) ?? 3600) : url }
    },
  ),
  action(
    'delete_file',
    'Delete file',
    'Deletes a file and all its versions, optionally purging its CDN cache.',
    { fileId: fileId(), purgeCache: Property.Checkbox({ displayName: 'Also purge the CDN cache', required: false }) },
    async (auth, props) => {
      const file = await getFile(auth, requireId(props.fileId))
      await api(auth, 'DELETE', `/v1/files/${encodeURIComponent(file.fileId)}`)
      const purge = props.purgeCache ? await api(auth, 'POST', '/v1/files/purge', { body: { url: `${file.url}*` } }) : undefined
      return { deleted: true, fileId: file.fileId, filePath: file.filePath, purge }
    },
  ),
  action(
    'copy_file',
    'Duplicate file',
    'Copies a file into a folder. Tags, custom metadata and other details are copied too.',
    {
      fileId: fileId(),
      destinationFolder: Property.ShortText({ displayName: 'Copy into folder', description: 'For example /archive/', required: true }),
      includeFileVersions: Property.Checkbox({ displayName: 'Copy all versions', required: false }),
    },
    (auth, props) =>
      withFilePath(auth, requireId(props.fileId), async (file) => {
        const destination = normalizeFolder(props.destinationFolder)
        await api(auth, 'POST', '/v1/files/copy', { body: { sourceFilePath: file.filePath, destinationPath: destination, includeFileVersions: Boolean(props.includeFileVersions) } })
        return { copied: true, from: file.filePath, to: `${destination}${file.name}`, file: await findInFolder(auth, destination, file.name) }
      }),
  ),
  action(
    'get_file_details',
    'Get file details',
    'Dimensions, size, URL, tags, custom metadata and more. Optionally adds embedded metadata such as EXIF.',
    { fileId: fileId(), includeEmbeddedMetadata: Property.Checkbox({ displayName: 'Include embedded metadata (EXIF and more)', required: false }) },
    async (auth, props) => {
      const file = await getFile(auth, requireId(props.fileId))
      if (!props.includeEmbeddedMetadata) return file
      return { ...file, embeddedMetadata: await api(auth, 'GET', `/v1/files/${encodeURIComponent(file.fileId)}/metadata`) }
    },
  ),
  action(
    'get_custom_metadata',
    'Get custom metadata',
    'Reads one custom metadata field from a file.',
    { fileId: fileId(), field: metadataField(true) },
    async (auth, props) => {
      const file = await getFile(auth, requireId(props.fileId))
      return { field: text(props.field), value: file.customMetadata?.[text(props.field)] ?? null }
    },
  ),
  action('get_tags', 'Get tags', 'Reads the tags and AI tags of a file.', { fileId: fileId() }, async (auth, props) => {
    const file = await getFile(auth, requireId(props.fileId))
    return { tags: file.tags ?? [], aiTags: (file.AITags ?? []).map((tag) => tag.name) }
  }),
  action(
    'move_file',
    'Move to folder',
    'Moves a file into another folder. ImageKit gives the moved file a new file ID; later steps should use "fileId" from this step.',
    { fileId: fileId(), destinationFolder: Property.ShortText({ displayName: 'Move into folder', description: 'For example /archive/', required: true }) },
    (auth, props) =>
      withFilePath(auth, requireId(props.fileId), async (file) => {
        const destination = normalizeFolder(props.destinationFolder)
        await api(auth, 'POST', '/v1/files/move', { body: { sourceFilePath: file.filePath, destinationPath: destination } })
        const moved = await findInFolder(auth, destination, file.name)
        return { moved: true, from: file.filePath, to: `${destination}${file.name}`, fileId: moved?.fileId, file: moved }
      }),
  ),
  action(
    'prepare_transformation',
    'Prepare a transformed version',
    'Requests a transformed URL ahead of time so the first visitor does not wait, and waits until ImageKit has it ready.',
    { fileId: fileId(), transformation: Property.ShortText({ displayName: 'Transformation', description: 'For example w-1200,f-auto or e-bgremove', required: true }) },
    async (auth, props) => {
      const file = await getFile(auth, requireId(props.fileId))
      const url = withTransformation(file.url, text(props.transformation))
      const ready = await waitForUrl(signUrl(auth, url, 3600), WAIT_SECONDS)
      return { url, ready: ready.ready, contentType: ready.contentType, bytes: ready.bytes }
    },
  ),
  action(
    'rename_file',
    'Rename file',
    'Renames a file in its folder. Its URL changes.',
    {
      fileId: fileId(),
      newFileName: Property.ShortText({ displayName: 'New file name', description: 'Including the extension, for example shoe-front.jpg', required: true }),
      purgeCache: Property.Checkbox({ displayName: 'Purge the old URL from the CDN', required: false }),
    },
    (auth, props) =>
      withFilePath(auth, requireId(props.fileId), async (file) => {
        const result = await api(auth, 'PUT', '/v1/files/rename', { body: { filePath: file.filePath, newFileName: text(props.newFileName), purgeCache: Boolean(props.purgeCache) } })
        return { renamed: true, from: file.filePath, to: `${folderOf(file.filePath)}${text(props.newFileName)}`, result }
      }),
  ),
  action(
    'search_files',
    'Search files',
    'Finds files with ImageKit search, for example tags IN ["sale"] AND createdAt > "7d". Use a Loop to go through them.',
    {
      searchQuery: Property.ShortText({ displayName: 'Search query', description: 'ImageKit search syntax. Leave empty to list a folder.', required: false }),
      folder: Property.ShortText({ displayName: 'In folder', required: false }),
      fileType: Property.StaticDropdown({
        displayName: 'File type',
        required: false,
        options: { options: [{ label: 'All files', value: 'all' }, { label: 'Images', value: 'image' }, { label: 'Everything except images', value: 'non-image' }] },
      }),
      sort: Property.StaticDropdown({
        displayName: 'Sort by',
        required: false,
        options: {
          options: [
            { label: 'Newest first', value: 'DESC_CREATED' },
            { label: 'Oldest first', value: 'ASC_CREATED' },
            { label: 'Recently updated', value: 'DESC_UPDATED' },
            { label: 'Name A to Z', value: 'ASC_NAME' },
            { label: 'Name Z to A', value: 'DESC_NAME' },
            { label: 'Largest first', value: 'DESC_SIZE' },
            { label: 'Smallest first', value: 'ASC_SIZE' },
          ],
        },
      }),
      limit: Property.Number({ displayName: 'Maximum results', description: '1 to 1000', required: false }),
    },
    async (auth, props) => {
      const files = await api<ImageKitFile[]>(auth, 'GET', '/v1/files', {
        query: {
          type: 'file',
          searchQuery: text(props.searchQuery) || undefined,
          path: text(props.folder) ? normalizeFolder(props.folder) : undefined,
          fileType: text(props.fileType) || undefined,
          sort: text(props.sort) || undefined,
          limit: Math.min(Math.max(num(props.limit) ?? 50, 1), 1000),
        },
      })
      return { count: files.length, files }
    },
  ),
  action(
    'set_publication',
    'Publish or unpublish file',
    'An unpublished file is not delivered on its URL. This is ImageKit\'s access control for a single file.',
    {
      fileId: fileId(),
      publish: Property.StaticDropdown({ displayName: 'Set to', required: true, options: { options: [{ label: 'Published', value: 'yes' }, { label: 'Unpublished', value: 'no' }] } }),
      includeFileVersions: Property.Checkbox({ displayName: 'Apply to all versions', required: false }),
    },
    (auth, props) =>
      api(auth, 'PATCH', `/v1/files/${encodeURIComponent(requireId(props.fileId))}/details`, {
        body: { publish: { isPublished: text(props.publish) === 'yes', includeFileVersions: Boolean(props.includeFileVersions) } },
      }),
  ),
  action(
    'update_custom_metadata',
    'Update custom metadata',
    'Sets or clears a custom metadata field on a file. The field must exist in your ImageKit account.',
    {
      fileId: fileId(),
      operation: Property.StaticDropdown({ displayName: 'Action', required: true, options: { options: [{ label: 'Set a value', value: 'set' }, { label: 'Clear the field', value: 'clear' }] } }),
      field: metadataField(true),
      value: Property.ShortText({ displayName: 'Value', description: 'For several values in a multi-select field, separate them with commas.', required: false }),
    },
    async (auth, props) => {
      const field = text(props.field)
      let value: unknown = null
      if (text(props.operation) !== 'clear') {
        const definition = (await listCustomMetadataFields(auth)).find((candidate) => candidate.name === field)
        const type = definition?.schema?.type
        const raw = text(props.value)
        value = type === 'Number' ? Number(raw) : type === 'Boolean' ? raw === 'true' || raw === 'yes' : type === 'MultiSelect' ? list(raw) : raw
      }
      return api(auth, 'PATCH', `/v1/files/${encodeURIComponent(requireId(props.fileId))}/details`, { body: { customMetadata: { [field]: value } } })
    },
  ),
  action(
    'update_tags',
    'Update tags',
    'Adds or removes tags on a file.',
    {
      fileId: fileId(),
      operation: Property.StaticDropdown({ displayName: 'Action', required: true, options: { options: [{ label: 'Add tags', value: 'add' }, { label: 'Remove tags', value: 'remove' }] } }),
      tags: Property.Array({ displayName: 'Tags', required: true }),
    },
    async (auth, props) => {
      const id = requireId(props.fileId)
      await api(auth, 'POST', text(props.operation) === 'remove' ? '/v1/files/removeTags' : '/v1/files/addTags', { body: { fileIds: [id], tags: list(props.tags) } })
      const file = await getFile(auth, id)
      return { tags: file.tags ?? [] }
    },
  ),
  action(
    'upload_from_http_response',
    'Upload file from an HTTP response',
    'Calls a URL and uploads the file it returns to the Media Library.',
    {
      url: Property.ShortText({ displayName: 'URL to call', required: true }),
      method: Property.StaticDropdown({ displayName: 'Method', required: false, options: { options: ['GET', 'POST', 'PUT'].map((value) => ({ label: value, value })) } }),
      headers: Property.Object({ displayName: 'Request headers', required: false }),
      body: Property.LongText({ displayName: 'Request body', required: false }),
      folder: Property.ShortText({ displayName: 'Upload into folder', required: false }),
      fileName: Property.ShortText({ displayName: 'File name', description: 'Leave empty to use the name from the response or URL.', required: false }),
      tags: Property.Array({ displayName: 'Tags', required: false }),
    },
    async (auth, props) => {
      const response = await fetch(text(props.url), {
        method: text(props.method) || 'GET',
        headers: Object.fromEntries(Object.entries((props.headers ?? {}) as Props).map(([key, value]) => [key, text(value)])),
        body: text(props.body) || undefined,
      })
      if (!response.ok) throw new Error(`The URL answered HTTP ${response.status}`)
      const bytes = await response.arrayBuffer()
      const disposition = response.headers.get('content-disposition')?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1]
      const name = text(props.fileName) || (disposition ? decodeURIComponent(disposition) : new URL(text(props.url)).pathname.split('/').pop()) || 'file'
      const file = new Blob([bytes], { type: response.headers.get('content-type') ?? 'application/octet-stream' })
      return upload(auth, { file, fileName: name, folder: normalizeFolder(props.folder), tags: list(props.tags), useUniqueFileName: true })
    },
  ),
  action(
    'upload_from_url',
    'Upload file from URL',
    'Uploads a file from a public URL to the Media Library.',
    {
      url: Property.ShortText({ displayName: 'File URL', required: true }),
      folder: Property.ShortText({ displayName: 'Upload into folder', required: false }),
      fileName: Property.ShortText({ displayName: 'File name', description: 'Leave empty to use the name in the URL.', required: false }),
      tags: Property.Array({ displayName: 'Tags', required: false }),
      customMetadata: Property.Object({ displayName: 'Custom metadata', required: false }),
      description: Property.LongText({ displayName: 'Description', required: false }),
      useUniqueFileName: Property.Checkbox({ displayName: 'Add a unique suffix if the name is taken', required: false, defaultValue: true }),
      preTransformation: Property.ShortText({ displayName: 'Transformation before storing', description: 'For example w-2000 to store a smaller original', required: false }),
    },
    (auth, props) =>
      upload(auth, {
        file: text(props.url),
        fileName: text(props.fileName) || new URL(text(props.url)).pathname.split('/').pop() || 'file',
        folder: normalizeFolder(props.folder),
        tags: list(props.tags),
        customMetadata: props.customMetadata as Props,
        description: text(props.description) || undefined,
        useUniqueFileName: props.useUniqueFileName !== false,
        preTransformation: text(props.preTransformation) || undefined,
      }),
  ),
  action(
    'purge_cache',
    'Purge CDN cache',
    'Removes a URL (and its transformations when it ends with *) from the CDN cache.',
    { url: Property.ShortText({ displayName: 'URL', description: 'Add * at the end to include all transformations', required: true }) },
    (auth, props) => api(auth, 'POST', '/v1/files/purge', { body: { url: text(props.url) } }),
  ),
]

const aiRules = () =>
  Property.Array({
    displayName: 'Rules',
    description: 'Each rule is a yes/no question and the tag to add when the answer is yes. Up to 10.',
    required: true,
    properties: {
      question: Property.ShortText({ displayName: 'Question', required: true }),
      tagIfYes: Property.ShortText({ displayName: 'Tag to add if yes', required: true }),
    },
  })

const mediaAnalysis = [
  action(
    'analyze_image',
    'Analyze image',
    'Reads format, dimensions, JPEG quality, transparency, colour profile, perceptual hash (for finding duplicates) and EXIF.',
    { fileId: fileId() },
    (auth, props) => api(auth, 'GET', `/v1/files/${encodeURIComponent(requireId(props.fileId))}/metadata`),
  ),
  action(
    'check_with_ai_rules',
    'Check image with AI rules',
    'Asks ImageKit AI up to 10 yes/no questions about an image and tags it for every "yes". Useful for moderation and review rules.',
    { fileId: fileId(), rules: aiRules(), waitForResult: waitForResult() },
    async (auth, props) => {
      const rules = (Array.isArray(props.rules) ? (props.rules as Props[]) : []).slice(0, 10)
      if (rules.length === 0) throw new Error('Add at least one rule')
      const tasks = rules.map((rule) => ({ type: 'yes_no', instruction: text(rule.question), on_yes: { add_tags: [text(rule.tagIfYes)] } }))
      const before = new Set((await getFile(auth, requireId(props.fileId))).tags ?? [])
      const result = await runExtension(auth, props, { name: 'ai-tasks', tasks }, 'ai-tasks')
      const tags = (result as { file?: ImageKitFile }).file?.tags ?? []
      const answeredYes = rules.filter((rule) => tags.includes(text(rule.tagIfYes)) && !before.has(text(rule.tagIfYes))).map((rule) => text(rule.question))
      return { ...result, answeredYes, tagsAdded: tags.filter((tag) => !before.has(tag)) }
    },
  ),
]

const aiEnrichment = [
  action(
    'generate_description',
    'Generate description (alt text)',
    'Writes a description of the image with ImageKit AI and saves it on the file. Use it as alt text or a caption.',
    { fileId: fileId(), waitForResult: waitForResult() },
    async (auth, props) => {
      const result = await runExtension(auth, props, { name: 'ai-auto-description' }, 'ai-auto-description')
      return { ...result, description: (result as { file?: ImageKitFile }).file?.description }
    },
  ),
  action(
    'auto_tag',
    'Tag image with AI',
    'Adds AI tags with Google or AWS image recognition.',
    {
      fileId: fileId(),
      provider: Property.StaticDropdown({
        displayName: 'Recognition service',
        required: true,
        options: { options: [{ label: 'Google', value: 'google-auto-tagging' }, { label: 'AWS', value: 'aws-auto-tagging' }] },
      }),
      minConfidence: Property.Number({ displayName: 'Minimum confidence (0 to 100)', required: true }),
      maxTags: Property.Number({ displayName: 'Maximum tags', required: true }),
      waitForResult: waitForResult(),
    },
    async (auth, props) => {
      const name = text(props.provider)
      const result = await runExtension(auth, props, { name, minConfidence: num(props.minConfidence), maxTags: num(props.maxTags) }, name)
      return { ...result, aiTags: ((result as { file?: ImageKitFile }).file?.AITags ?? []).filter((tag) => tag.source === name) }
    },
  ),
  action(
    'tag_with_ai_rules',
    'Tag image with custom AI rules',
    'Asks ImageKit AI to pick matching tags from your own list, guided by an instruction.',
    {
      fileId: fileId(),
      instruction: Property.LongText({ displayName: 'Instruction', description: 'For example: Which product categories are visible?', required: true }),
      vocabulary: Property.Array({ displayName: 'Tags to choose from', description: 'Up to 30', required: true }),
      maxSelections: Property.Number({ displayName: 'Maximum tags to add', required: false }),
      waitForResult: waitForResult(),
    },
    async (auth, props) => {
      const before = new Set((await getFile(auth, requireId(props.fileId))).tags ?? [])
      const task = { type: 'select_tags', instruction: text(props.instruction), vocabulary: list(props.vocabulary).slice(0, 30), ...(num(props.maxSelections) ? { max_selections: num(props.maxSelections) } : {}) }
      const result = await runExtension(auth, props, { name: 'ai-tasks', tasks: [task] }, 'ai-tasks')
      const tags = (result as { file?: ImageKitFile }).file?.tags ?? []
      return { ...result, tagsAdded: tags.filter((tag) => !before.has(tag)) }
    },
  ),
  action(
    'fill_metadata_with_ai',
    'Fill a metadata field with AI',
    'Asks ImageKit AI to choose the value of a custom metadata field, for example Season or Product type.',
    {
      fileId: fileId(),
      field: metadataField(true),
      instruction: Property.LongText({ displayName: 'Instruction', required: true }),
      vocabulary: Property.Array({ displayName: 'Values to choose from', description: 'Optional for select fields, which use their own options.', required: false }),
      waitForResult: waitForResult(),
    },
    async (auth, props) => {
      const vocabulary = list(props.vocabulary).slice(0, 30)
      const task = { type: 'select_metadata', field: text(props.field), instruction: text(props.instruction), ...(vocabulary.length ? { vocabulary } : {}) }
      const result = await runExtension(auth, props, { name: 'ai-tasks', tasks: [task] }, 'ai-tasks')
      return { ...result, value: (result as { file?: ImageKitFile }).file?.customMetadata?.[text(props.field)] ?? null }
    },
  ),
]

const libraryTarget = {
  folder: Property.ShortText({ displayName: 'Save into folder', required: false }),
  fileName: Property.ShortText({ displayName: 'File name', description: 'For example banner.jpg', required: false }),
  tags: Property.Array({ displayName: 'Tags', required: false }),
}

const mediaGeneration = [
  action(
    'generate_image_from_text',
    'Generate image from text',
    'Creates an image from a description with ImageKit AI and saves it to the Media Library.',
    { prompt: Property.LongText({ displayName: 'Describe the image', required: true }), ...libraryTarget },
    (auth, props) => {
      const name = text(props.fileName) || 'generated.jpg'
      return generateToLibrary(auth, props, `${auth.urlEndpoint}/ik-genimg-prompte-${encodePrompt(text(props.prompt))}/${encodeURIComponent(name)}`, name)
    },
  ),
  action(
    'generate_image_from_reference',
    'Generate image from a reference image',
    'Creates a new image from an existing one and a description of the change, with ImageKit AI.',
    { fileId: fileId(), prompt: Property.LongText({ displayName: 'Describe the new image', required: true }), saveAs: saveAs(), newFileName: newFileName() },
    (auth, props) => applyEdit(auth, props, `e-edit-prompte-${encodePrompt(text(props.prompt))}`),
  ),
]

const fontOptions = ['Open Sans', 'Roboto', 'Lato', 'Montserrat', 'Ubuntu', 'Lora', 'Kanit', 'Lobster', 'Arvo', 'PT Mono'].map((font) => ({ label: font, value: font.replace(/ /g, '%20') }))
const colour = (value: unknown) => text(value).replace(/^#/, '')

const mediaEditing = [
  action(
    'set_background',
    'Add background colour or image',
    'Removes the background and puts a solid colour or another image behind the subject (remove.bg extension).',
    {
      fileId: fileId(),
      mode: Property.StaticDropdown({ displayName: 'Background', required: true, options: { options: [{ label: 'Solid colour', value: 'color' }, { label: 'Image', value: 'image' }] } }),
      value: Property.ShortText({ displayName: 'Colour or image URL', description: 'A hex colour such as ffffff, a colour name, or an image URL', required: true }),
      waitForResult: waitForResult(),
    },
    (auth, props) =>
      runExtension(auth, props, { name: 'remove-bg', options: text(props.mode) === 'image' ? { bg_image_url: text(props.value) } : { bg_color: colour(props.value) } }, 'remove-bg'),
  ),
  action(
    'change_background_with_ai',
    'Change background with AI',
    'Replaces the background with a scene you describe.',
    { fileId: fileId(), prompt: Property.ShortText({ displayName: 'New background', description: 'For example: a marble kitchen counter', required: true }), saveAs: saveAs(), newFileName: newFileName() },
    (auth, props) => applyEdit(auth, props, `e-changebg-prompte-${encodePrompt(text(props.prompt))}`),
  ),
  action(
    'add_drop_shadow',
    'Add drop shadow',
    'Adds a realistic shadow under the subject. The image needs a transparent background; remove it first if needed.',
    {
      fileId: fileId(),
      azimuth: Property.Number({ displayName: 'Light direction (0 to 360)', required: false }),
      elevation: Property.Number({ displayName: 'Light height (0 to 90)', required: false }),
      saturation: Property.Number({ displayName: 'Shadow strength (0 to 100)', required: false }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const parts = [num(props.azimuth) !== undefined ? `az-${num(props.azimuth)}` : '', num(props.elevation) !== undefined ? `el-${num(props.elevation)}` : '', num(props.saturation) !== undefined ? `st-${num(props.saturation)}` : ''].filter(Boolean)
      return applyEdit(auth, props, parts.length ? `e-dropshadow-${parts.join('_')}` : 'e-dropshadow', { extension: 'png' })
    },
  ),
  action(
    'add_image_overlay',
    'Add image overlay',
    'Places another image from your Media Library, such as a logo, on top.',
    {
      fileId: fileId(),
      overlayPath: Property.ShortText({ displayName: 'Overlay image path', description: 'For example /logos/logo-white.png', required: true }),
      position: Property.StaticDropdown({ displayName: 'Position', required: false, options: { options: POSITIONS } }),
      width: Property.Number({ displayName: 'Overlay width (pixels)', required: false }),
      x: Property.Number({ displayName: 'Horizontal offset (pixels)', required: false }),
      y: Property.Number({ displayName: 'Vertical offset (pixels)', required: false }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const layer = [`l-image`, `i-${text(props.overlayPath).replace(/^\/+/, '').replace(/\//g, '@@')}`]
      if (num(props.width)) layer.push(`w-${num(props.width)}`)
      if (text(props.position)) layer.push(`lfo-${text(props.position)}`)
      if (num(props.x) !== undefined) layer.push(`lx-${num(props.x)! < 0 ? `N${Math.abs(num(props.x)!)}` : num(props.x)}`)
      if (num(props.y) !== undefined) layer.push(`ly-${num(props.y)! < 0 ? `N${Math.abs(num(props.y)!)}` : num(props.y)}`)
      return applyEdit(auth, props, [...layer, 'l-end'].join(','))
    },
  ),
  action(
    'add_text_overlay',
    'Add text overlay',
    'Draws text on the image, for example a price or a "Sale" label.',
    {
      fileId: fileId(),
      text: Property.ShortText({ displayName: 'Text', required: true }),
      font: Property.StaticDropdown({ displayName: 'Font', required: false, options: { options: fontOptions } }),
      size: Property.Number({ displayName: 'Size (pixels)', required: false }),
      color: Property.ShortText({ displayName: 'Colour', description: 'Hex such as FFFFFF', required: false }),
      style: Property.StaticMultiSelectDropdown({ displayName: 'Style', required: false, options: { options: [{ label: 'Bold', value: 'b' }, { label: 'Italic', value: 'i' }] } }),
      background: Property.ShortText({ displayName: 'Background colour', description: 'Hex such as 000000, or leave empty', required: false }),
      position: Property.StaticDropdown({ displayName: 'Position', required: false, options: { options: POSITIONS } }),
      x: Property.Number({ displayName: 'Horizontal offset (pixels)', required: false }),
      y: Property.Number({ displayName: 'Vertical offset (pixels)', required: false }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const layer = ['l-text', `ie-${encodeURIComponent(Buffer.from(text(props.text), 'utf8').toString('base64'))}`]
      if (text(props.font)) layer.push(`ff-${text(props.font)}`)
      if (num(props.size)) layer.push(`fs-${num(props.size)}`)
      if (text(props.color)) layer.push(`co-${colour(props.color)}`)
      const styles = Array.isArray(props.style) ? (props.style as string[]) : []
      if (styles.length) layer.push(`tg-${styles.join('_')}`)
      if (text(props.background)) layer.push(`bg-${colour(props.background)}`, 'pa-10')
      if (text(props.position)) layer.push(`lfo-${text(props.position)}`)
      if (num(props.x) !== undefined) layer.push(`lx-${num(props.x)! < 0 ? `N${Math.abs(num(props.x)!)}` : num(props.x)}`)
      if (num(props.y) !== undefined) layer.push(`ly-${num(props.y)! < 0 ? `N${Math.abs(num(props.y)!)}` : num(props.y)}`)
      return applyEdit(auth, props, [...layer, 'l-end'].join(','))
    },
  ),
  action(
    'apply_transformation',
    'Apply custom transformation',
    'Applies any ImageKit transformation string, for example w-800,h-800,cm-pad_resize,bg-F3F3F3.',
    { fileId: fileId(), transformation: Property.ShortText({ displayName: 'Transformation', required: true }), saveAs: saveAs(), newFileName: newFileName() },
    (auth, props) => applyEdit(auth, props, text(props.transformation)),
  ),
  action(
    'change_format_quality',
    'Change format and quality',
    'Converts the file to another format and quality.',
    {
      fileId: fileId(),
      format: Property.StaticDropdown({
        displayName: 'Format',
        required: false,
        options: { options: ['jpg', 'png', 'webp', 'avif', 'gif', 'mp4', 'webm'].map((value) => ({ label: value.toUpperCase(), value })) },
      }),
      quality: Property.Number({ displayName: 'Quality (1 to 100)', required: false }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const parts = [text(props.format) ? `f-${text(props.format)}` : '', num(props.quality) ? `q-${num(props.quality)}` : ''].filter(Boolean)
      if (parts.length === 0) throw new Error('Choose a format or a quality')
      return applyEdit(auth, props, parts.join(','), { extension: text(props.format) || undefined })
    },
  ),
  action(
    'crop',
    'Crop image or video',
    'Crops to a size, keeping the most important part in view.',
    {
      fileId: fileId(),
      width: Property.Number({ displayName: 'Width (pixels)', required: false }),
      height: Property.Number({ displayName: 'Height (pixels)', required: false }),
      focus: Property.StaticDropdown({
        displayName: 'Keep in view',
        required: false,
        options: {
          options: [
            { label: 'Most important part (smart)', value: 'auto' },
            { label: 'Face', value: 'face' },
            { label: 'Centre', value: 'center' },
            { label: 'Top', value: 'top' },
            { label: 'Bottom', value: 'bottom' },
            { label: 'Left', value: 'left' },
            { label: 'Right', value: 'right' },
          ],
        },
      }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const parts = [num(props.width) ? `w-${num(props.width)}` : '', num(props.height) ? `h-${num(props.height)}` : '', text(props.focus) ? `fo-${text(props.focus)}` : ''].filter(Boolean)
      if (!num(props.width) && !num(props.height)) throw new Error('Give a width, a height, or both')
      return applyEdit(auth, props, parts.join(','))
    },
  ),
  action(
    'extend_with_ai',
    'Extend image with AI',
    'Makes the canvas bigger and fills the new area with AI-generated content (generative fill).',
    {
      fileId: fileId(),
      width: Property.Number({ displayName: 'New width (pixels)', required: true }),
      height: Property.Number({ displayName: 'New height (pixels)', required: true }),
      prompt: Property.ShortText({ displayName: 'What to fill with', description: 'Optional, for example: more beach', required: false }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => {
      const fill = text(props.prompt) ? `bg-genfill-prompte-${encodePrompt(text(props.prompt))}` : 'bg-genfill'
      return applyEdit(auth, props, `${fill},w-${num(props.width)},h-${num(props.height)},cm-pad_resize`)
    },
  ),
  action(
    'improve_image',
    'Improve image quality',
    'Improves brightness, contrast and detail, or upscales a small image.',
    {
      fileId: fileId(),
      method: Property.StaticDropdown({
        displayName: 'Improvement',
        required: true,
        options: {
          options: [
            { label: 'AI retouch (overall quality)', value: 'e-retouch' },
            { label: 'Contrast and brightness', value: 'e-contrast' },
            { label: 'Sharpen', value: 'e-sharpen' },
            { label: 'AI upscale (up to 16 MP)', value: 'e-upscale' },
          ],
        },
      }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => applyEdit(auth, props, text(props.method)),
  ),
  action(
    'recolor_with_ai',
    'Recolour object with AI',
    'Changes the colour of something in the image, keeping the rest as it is.',
    {
      fileId: fileId(),
      object: Property.ShortText({ displayName: 'Object', description: 'For example: the jacket', required: true }),
      color: Property.ShortText({ displayName: 'New colour', description: 'For example: navy blue', required: true }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => applyEdit(auth, props, `e-edit-prompte-${encodePrompt(`Change the colour of ${text(props.object)} to ${text(props.color)}. Keep everything else exactly the same.`)}`),
  ),
  action(
    'remove_background',
    'Remove image background',
    'Removes the background, leaving the subject on transparency.',
    {
      fileId: fileId(),
      method: Property.StaticDropdown({
        displayName: 'Method',
        required: true,
        options: {
          options: [
            { label: 'ImageKit (about a tenth of the cost)', value: 'imagekit' },
            { label: 'remove.bg (finest edges, replaces the original)', value: 'removebg' },
          ],
        },
      }),
      saveAs: saveAs(),
      newFileName: newFileName(),
      waitForResult: waitForResult(),
    },
    (auth, props) =>
      text(props.method) === 'removebg' ? runExtension(auth, props, { name: 'remove-bg' }, 'remove-bg') : applyEdit(auth, props, 'e-bgremove', { extension: 'png' }),
  ),
  action(
    'resize',
    'Resize image or video',
    'Resizes by width or height and keeps the proportions. A value below 1 is a fraction, for example 0.5 for half.',
    {
      fileId: fileId(),
      dimension: Property.StaticDropdown({ displayName: 'Resize by', required: true, options: { options: [{ label: 'Width', value: 'w' }, { label: 'Height', value: 'h' }] } }),
      value: Property.Number({ displayName: 'Size', description: 'Pixels, or a fraction such as 0.5', required: true }),
      saveAs: saveAs(),
      newFileName: newFileName(),
    },
    (auth, props) => applyEdit(auth, props, `${text(props.dimension)}-${num(props.value)}`),
  ),
]

export const imagekitPiece = createPiece({
  displayName: 'ImageKit',
  description: 'Manage, analyse, enrich, generate and edit files in your ImageKit Media Library.',
  logoUrl: '/dam-flows/app/icons/imagekit.png',
  authors: ['imagekit'],
  auth: imagekitAuth,
  actions: [...mediaManagement, ...mediaAnalysis, ...aiEnrichment, ...mediaGeneration, ...mediaEditing] as never,
  triggers: [],
})
