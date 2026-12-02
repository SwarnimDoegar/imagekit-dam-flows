import { DAY_NAMES, EXAMPLE_FILE, FILE_KINDS, MAX_SEARCH_RESULTS } from '../flow'
import type { ScheduleSpec, SearchQuery } from '../flow'
import type { FieldMap } from '../fields'
import { defineTrigger } from './define'

export function describeSchedule(schedule: ScheduleSpec, timezone?: string): string {
  void timezone
  switch (schedule.every) {
    case 'once': return `Once at ${schedule.at} (UTC)`
    case 'minutes':
      return schedule.interval === 1 ? 'Every minute' : `Every ${schedule.interval} minutes`
    case 'hours':
      return schedule.interval === 1 ? 'Every hour' : `Every ${schedule.interval} hours`
    case 'day':
      return `Every day at ${schedule.at} UTC`
    case 'week':
      return `Every ${schedule.days.map((day) => DAY_NAMES[day]).join(', ')} at ${schedule.at} UTC`
    case 'month': return `Every month on day ${schedule.dayOfMonth} at ${schedule.at} UTC`
    case 'cron': return `Cron ${schedule.expression} (UTC)`
  }
}

const scheduleFields: FieldMap = {
  schedule: { type: 'schedule', label: 'Run' },
}

const scheduledRun = { runLabel: 'Run now', runHint: 'Run once now with the test data shown on the trigger' }

export const scheduled = defineTrigger({
  type: 'schedule',
  title: 'On a schedule',
  description: 'Runs every few minutes, hours, days or weeks.',
  group: 'Schedule',
  fields: scheduleFields,
  defaults: () => ({ type: 'schedule', schedule: { every: 'day', at: '09:00' }, timezone: 'UTC' }),
  finish: (trigger) => ({ ...trigger, timezone: 'UTC' }),
  summary: (trigger) => describeSchedule(trigger.schedule, trigger.timezone),
  sample: () => ({ scheduledAt: new Date().toISOString() }),
  testData: 'none',
  usesFiles: false,
  ...scheduledRun,
  schedule: (trigger) => ({ spec: trigger.schedule, timezone: trigger.timezone }),
})

const hasCondition = (query: SearchQuery) => Boolean(query.folder || query.tags || query.metadataField || query.uploadedWithinDays || query.fileKinds)

export const scheduledSearch = defineTrigger({
  type: 'search.scheduled',
  title: 'Scheduled search',
  description: 'On a schedule, finds files that match and runs once for each.',
  group: 'Schedule',
  fields: {
    ...scheduleFields,
    query: {
      type: 'object',
      label: 'Find files',
      fields: {
        folder: { type: 'folder', label: 'In folder', help: 'Leave empty to search everywhere.', placeholder: '/products/' },
        tags: { type: 'tags', label: 'With any of these tags', help: 'Separate tags with commas.', placeholder: 'draft, needs-review' },
        metadataField: { type: 'text', label: 'Custom metadata field', placeholder: 'For example status', max: 100 },
        metadataValue: { type: 'text', label: 'Has the value', placeholder: 'any value', max: 200 },
        uploadedWithinDays: { type: 'number', label: 'Uploaded in the last', unit: 'days', integer: true, min: 1, max: 3650, placeholder: 'any time', message: 'Uploaded within must be 1 to 3650 days' },
        fileKinds: { type: 'multiSelect', label: 'File types', options: FILE_KINDS },
      },
      refine: (query) => (hasCondition(query as SearchQuery) ? undefined : 'Add at least one search condition, for example a folder or a tag'),
    },
    limit: { type: 'number', label: 'Files per run', help: 'The flow runs once for each file found, up to this many.', integer: true, min: 1, max: MAX_SEARCH_RESULTS, default: 50, message: `Process 1 to ${MAX_SEARCH_RESULTS} files per run` },
    fetchAll: { type: 'boolean', label: 'Fetch all results', default: false, help: 'Fetch every page up to the run item limit.' },
  },
  defaults: () => ({ type: 'search.scheduled', schedule: { every: 'day', at: '09:00' }, timezone: 'UTC', query: { folder: '/' }, limit: 50, fetchAll: false }),
  finish: (trigger) => ({ ...trigger, timezone: 'UTC' }),
  summary: (trigger) => describeSchedule(trigger.schedule, trigger.timezone),
  sample: (_trigger, test) => ({ scheduledAt: new Date().toISOString(), file: test.files[0] ?? EXAMPLE_FILE, search: { total: 1, index: 0 } }),
  testData: 'files',
  usesFiles: true,
  ...scheduledRun,
  schedule: (trigger) => ({ spec: trigger.schedule, timezone: trigger.timezone }),
})
