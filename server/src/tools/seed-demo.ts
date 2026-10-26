const API = process.env.API_URL ?? 'http://localhost:3000'
const MEDIA = process.env.MEDIA_URL ?? 'http://localhost:3100'
const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'local-service-token'
const ACCOUNT = process.env.DEMO_ACCOUNT ?? 'demo'
const ACCOUNT_NAME = process.env.DEMO_ACCOUNT_NAME ?? 'Demo Retail Co'
const SAMPLE = 'https://ik.imagekit.io/demo'

const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${SERVICE_TOKEN}`,
  'x-ik-account-id': ACCOUNT,
  'x-ik-account-name': ACCOUNT_NAME,
  'x-ik-user-id': 'seed@imagekit.example',
}

async function call(base: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  const json = text ? JSON.parse(text) : undefined
  if (!response.ok) {
    throw new Error(`${method} ${path} failed: ${response.status} ${text}`)
  }
  return json
}

const api = (method: string, path: string, body?: unknown) => call(API, method, path, body)
const media = (method: string, path: string, body?: unknown) => call(MEDIA, method, path, body)

async function main() {
  const existing = (await api('GET', '/v1/flows')) as { name: string }[]
  if (existing.length > 0) {
    console.log(`Account "${ACCOUNT}" already has ${existing.length} flows; nothing to seed.`)
    return
  }

  const called = await api('POST', '/v1/flows', {
    name: 'Make a square thumbnail',
    trigger: { type: 'flow.called', inputs: [{ key: 'url', label: 'Image URL', type: 'text', required: true }, { key: 'size', label: 'Size in pixels', type: 'number', required: false }] },
    steps: [{ kind: 'piece', name: 'thumb', piece: 'image-helper', action: 'resize_image', input: { image: '{{trigger.input.url}}', width: 300, height: 300, aspectRatio: true, resultFileName: 'thumb' } }],
  })

  const flows = [
    {
      name: 'Product copy',
      trigger: {
        type: 'manual',
        batch: false,
        inputs: [
          { key: 'name', label: 'Product name', type: 'text', required: true },
          { key: 'price', label: 'Price', type: 'number', required: true },
          { key: 'quantity', label: 'Quantity', type: 'number', required: true },
        ],
      },
      steps: [
        { kind: 'piece', name: 'slug', piece: 'text-helper', action: 'slugify', input: { text: '{{trigger.inputs.name}}' } },
        { kind: 'piece', name: 'total', piece: 'math-helper', action: 'multiplication_math', input: { first_number: '{{trigger.inputs.price}}', second_number: '{{trigger.inputs.quantity}}' } },
        {
          kind: 'branch',
          name: 'orderSize',
          condition: { left: '{{steps.total.output}}', operator: 'greater_than', right: 100 },
          then: [{ kind: 'piece', name: 'bigLabel', piece: 'text-helper', action: 'concat', input: { texts: ['Big order', '{{steps.slug.output}}'], separator: ': ' } }],
          else: [{ kind: 'piece', name: 'smallLabel', piece: 'text-helper', action: 'concat', input: { texts: ['Small order', '{{steps.slug.output}}'], separator: ': ' } }],
        },
      ],
    },
    {
      name: 'Thumbnails for selected images',
      trigger: { type: 'manual', batch: true, inputs: [] },
      steps: [
        {
          kind: 'loop',
          name: 'eachFile',
          items: '{{trigger.files}}',
          steps: [{ kind: 'callFlow', name: 'makeThumb', flowId: called._id, wait: true, input: { url: '{{loop.item.url}}' } }],
        },
      ],
    },
    {
      name: 'Thumbnail on upload',
      trigger: { type: 'file.uploaded', folder: '/products/', fileKinds: ['image'] },
      steps: [
        { kind: 'piece', name: 'meta', piece: 'image-helper', action: 'get_meta_data', input: { image: '{{trigger.file.url}}' } },
        { kind: 'piece', name: 'thumb', piece: 'image-helper', action: 'resize_image', input: { image: '{{trigger.file.url}}', width: 300, height: 300, aspectRatio: true, resultFileName: 'thumb' } },
      ],
    },
    {
      name: 'Sale tag added',
      trigger: { type: 'tags.changed', change: 'added', tag: 'sale' },
      steps: [
        { kind: 'wait', name: 'pause', duration: 10, unit: 'seconds' },
        { kind: 'piece', name: 'note', piece: 'text-helper', action: 'concat', input: { texts: ['Now on sale', '{{trigger.file.name}}'], separator: ': ' } },
      ],
    },
    {
      name: 'Approved for the website',
      trigger: { type: 'metadata.changed', field: 'status', value: 'approved' },
      steps: [{ kind: 'piece', name: 'qr', piece: 'qrcode', action: 'text_to_qrcode', input: { text: '{{trigger.file.url}}' } }],
    },
    {
      name: 'Moved to archive',
      trigger: { type: 'file.moved', folder: '/archive/' },
      steps: [{ kind: 'piece', name: 'note', piece: 'text-helper', action: 'concat', input: { texts: ['Archived', '{{trigger.file.name}}', 'from', '{{trigger.movedFrom}}'], separator: ' ' } }],
    },
    {
      name: 'Daily drafts check',
      trigger: { type: 'search.scheduled', schedule: { every: 'day', at: '09:00' }, timezone: 'Asia/Kolkata', query: { folder: '/products/', tags: ['draft'] }, limit: 50 },
      steps: [{ kind: 'piece', name: 'note', piece: 'text-helper', action: 'concat', input: { texts: ['Still a draft', '{{trigger.file.filePath}}'], separator: ': ' } }],
    },
    {
      name: 'Weekly report',
      enabled: false,
      trigger: { type: 'schedule', schedule: { every: 'week', at: '10:00', days: [1] }, timezone: 'Asia/Kolkata' },
      steps: [{ kind: 'piece', name: 'when', piece: 'date-helper', action: 'get_current_date', input: { timeFormat: 'YYYY-MM-DD', timeZone: 'UTC' } }],
    },
    {
      name: 'Video ready',
      trigger: { type: 'imagekit.event', events: ['video.transformation.ready'] },
      steps: [{ kind: 'piece', name: 'note', piece: 'text-helper', action: 'concat', input: { texts: ['Video ready', '{{trigger.file.name}}'], separator: ': ' } }],
    },
    {
      name: 'Webhook greeting',
      trigger: { type: 'webhook' },
      steps: [{ kind: 'piece', name: 'greeting', piece: 'text-helper', action: 'concat', input: { texts: ['Hello', '{{trigger.body.name}}'], separator: ', ' } }],
    },
  ]
  for (const flow of flows) {
    const saved = await api('POST', '/v1/flows', flow)
    console.log(`Flow: ${saved.name}${saved.webhookUrl ? ` (webhook ${saved.webhookUrl})` : ''}`)
  }

  const files = [
    { url: `${SAMPLE}/default-image.jpg`, filePath: '/products/blue-trail-runner.jpg', tags: ['shoes', 'draft'], customMetadata: { status: 'review' } },
    { url: `${SAMPLE}/medium_cafe_B1iTdD0C.jpg`, filePath: '/products/cafe-table.jpg', tags: ['furniture'], customMetadata: { status: 'review' } },
    { url: `${SAMPLE}/img/plant.jpeg`, filePath: '/lifestyle/plant.jpeg', tags: ['lifestyle'], customMetadata: {} },
  ]
  for (const file of files) {
    await media('POST', '/v1/files', file)
  }
  console.log(`Seeded account "${ACCOUNT}" (${ACCOUNT_NAME}) with ${flows.length + 1} flows and ${files.length} files.`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
