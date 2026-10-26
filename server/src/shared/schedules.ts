import { ScheduleNotFoundError, ScheduleOverlapPolicy, type ScheduleOptions } from '@temporalio/client'
import { config } from './config'
import { scheduleOf, type ScheduleSpec } from '../dsl'
import type { ScheduledTriggerInput } from './run-types'
import type { FlowDoc } from './mongo'
import { getTemporalClient } from './runs'

const DAY_NAMES = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as const

export const scheduleIdFor = (flowId: string) => `flow-${flowId}`

function toSpec(schedule: ScheduleSpec, timezone: string): ScheduleOptions['spec'] {
  if (schedule.every === 'minutes') return { intervals: [{ every: `${schedule.interval}m` }] }
  if (schedule.every === 'hours') return { intervals: [{ every: `${schedule.interval}h` }] }
  const [hour, minute] = schedule.at.split(':').map(Number)
  if (schedule.every === 'day') return { calendars: [{ hour, minute }], timezone }
  return { calendars: [{ hour, minute, dayOfWeek: schedule.days.map((day) => DAY_NAMES[day]) }], timezone }
}

export async function syncFlowSchedule(flow: FlowDoc): Promise<void> {
  const client = await getTemporalClient()
  const handle = client.schedule.getHandle(scheduleIdFor(flow._id))
  const schedule = scheduleOf(flow.trigger)
  if (!schedule) {
    await removeFlowSchedule(flow._id)
    return
  }
  const args: [ScheduledTriggerInput] = [{ accountId: flow.accountId, flowId: flow._id }]
  const action = {
    type: 'startWorkflow' as const,
    workflowType: 'scheduledTrigger',
    taskQueue: config.flowsTaskQueue(),
    args,
    workflowId: `scheduled-${flow._id}`,
  }
  const spec = toSpec(schedule.spec, schedule.timezone)
  const paused = !flow.enabled
  try {
    await handle.update((previous) => ({ ...previous, spec, action, state: { ...previous.state, paused } }))
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error
    await client.schedule.create({
      scheduleId: scheduleIdFor(flow._id),
      spec,
      action,
      policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1 minute' },
      state: { paused },
      memo: { accountId: flow.accountId, flowId: flow._id },
    })
  }
}

export async function removeFlowSchedule(flowId: string): Promise<void> {
  const client = await getTemporalClient()
  try {
    await client.schedule.getHandle(scheduleIdFor(flowId)).delete()
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error
  }
}

export async function nextRunTimes(flowId: string): Promise<string[]> {
  const client = await getTemporalClient()
  try {
    const description = await client.schedule.getHandle(scheduleIdFor(flowId)).describe()
    return description.info.nextActionTimes.slice(0, 3).map((time) => time.toISOString())
  } catch (error) {
    if (error instanceof ScheduleNotFoundError) return []
    throw error
  }
}
