import { getCollections } from '../shared/mongo'
import { getTemporalClient } from '../shared/runs'
import { sleep } from './helpers'

const API = process.env.API_URL ?? 'http://localhost:3000'
const MEDIA = process.env.MEDIA_URL ?? 'http://localhost:3100'
const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'local-service-token'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'local-admin-token'
const ITEMS = Number(process.env.PROBE_ITEMS ?? 1000)
const WEIGHT = Number(process.env.PROBE_WEIGHT ?? 1)


async function call(method: string, url: string, accountId: string, body?: unknown, token = SERVICE_TOKEN) {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-ik-account-id': accountId, 'x-ik-user-id': 'probe@example.com' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : undefined }
}

async function main() {
  const accountId = `rlprobe-${Date.now().toString(36)}`
  await call('PUT', `${API}/internal/accounts/${accountId}/plan`, accountId, { tier: 'free', weight: WEIGHT, runsPerHour: 100000 }, ADMIN_TOKEN)
  const connection = (await call('POST', `${API}/v1/connections`, accountId, { name: 'echo', piece: 'echo-auth', values: { secret_text: 'probe' } })).json
  const flow = (await call('POST', `${API}/v1/flows`, accountId, { name: 'probe', trigger: { type: 'manual', needsFiles: true, inputs: [] }, steps: [{ kind: 'piece', name: 'tick', piece: 'echo-auth', action: 'delay', connectionId: connection._id, input: { ms: 0 } }] })).json
  const fileIds: string[] = []
  for (let start = 0; start < ITEMS; start += 50) {
    const created = await Promise.all(Array.from({ length: Math.min(50, ITEMS - start) }, (_, index) => call('POST', `${MEDIA}/v1/files`, accountId, { url: 'https://ik.imagekit.io/demo/default-image.jpg', filePath: `/probe/f-${start + index}.jpg` })))
    fileIds.push(...created.map((result) => result.json.fileId))
  }
  const t0 = Date.now()
  const started = await call('POST', `${API}/v1/flows/${flow._id}/run`, accountId, { fileIds })
  const runId = started.json.runId
  const { runs, runSteps } = await getCollections()
  for (;;) {
    const run = await runs.findOne({ _id: runId })
    if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status)) break
    await sleep(200)
  }
  const total = Date.now() - t0
  const steps = await runSteps.find({ runId }).project({ finishedAt: 1 }).toArray()
  const times = steps.map((step) => step.finishedAt.getTime()).sort((a, b) => a - b)
  const client = await getTemporalClient()
  const starts: number[] = []
  const history = await client.workflow.getHandle(runId).fetchHistory()
  for (const event of history.events ?? []) {
    if (event.activityTaskStartedEventAttributes && event.eventTime) starts.push(Number(event.eventTime.seconds) * 1000 + Math.floor((event.eventTime.nanos ?? 0) / 1e6))
  }
  starts.sort((a, b) => a - b)
  const perSecond = new Map<number, number>()
  for (const at of starts) perSecond.set(Math.floor((at - starts[0]) / 1000), (perSecond.get(Math.floor((at - starts[0]) / 1000)) ?? 0) + 1)
  console.log(JSON.stringify({ accountId, weight: WEIGHT, items: ITEMS, runId, totalMs: total, stepRecords: steps.length, recordSpreadMs: times[times.length - 1] - times[0], activityStarts: starts.length, activityStartSpreadMs: starts[starts.length - 1] - starts[0], startsPerSecondBucket: Object.fromEntries(perSecond) }, null, 2))
  process.exit(0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
