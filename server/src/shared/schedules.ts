import { scheduleOf, ValidationError, type ScheduleSpec } from '../dsl'
import { config } from './config'
import { getCollections, type FlowDoc } from './mongo'
import { parseExpression } from 'cron-parser'

type WallClock = { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

const NEVER = new Date(8640000000000000)

export function wallClock(date: Date, _timezone: string): WallClock {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes(), weekday: date.getUTCDay() }
}

export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, _timezone: string): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute))
}

export function nextFireTime(spec: ScheduleSpec, _timezone: string, after: Date): Date {
  const from = after.getTime()
  if (spec.every === 'once') {
    const instant = new Date(spec.at)
    return instant.getTime() > from ? instant : NEVER
  }
  if (spec.every === 'cron') return parseExpression(spec.expression, { currentDate: after, tz: 'UTC' }).next().toDate()
  if (spec.every === 'minutes' || spec.every === 'hours') {
    const step = spec.interval * (spec.every === 'minutes' ? 60_000 : 3_600_000)
    return new Date((Math.floor(from / step) + 1) * step)
  }
  const [hour, minute] = spec.at.split(':').map(Number)
  const start = wallClock(after, 'UTC')
  for (let offset = 0; offset <= (spec.every === 'month' ? 13 : 8); offset++) {
    const candidateDay = spec.every === 'month'
      ? new Date(Date.UTC(start.year, start.month - 1 + offset, Math.min(spec.dayOfMonth, new Date(Date.UTC(start.year, start.month + offset, 0)).getUTCDate()), 12))
      : new Date(Date.UTC(start.year, start.month - 1, start.day + offset, 12))
    const candidate = zonedTimeToUtc(candidateDay.getUTCFullYear(), candidateDay.getUTCMonth() + 1, candidateDay.getUTCDate(), hour, minute, 'UTC')
    if (candidate.getTime() <= from) continue
    if (spec.every === 'week' && !spec.days.includes(candidate.getUTCDay())) continue
    return candidate
  }
  throw new Error('Could not compute the next schedule time')
}

export function checkScheduleFloor(spec: ScheduleSpec): void {
  const floor = config.minScheduleIntervalMinutes()
  if ((spec.every === 'minutes' && spec.interval < floor) || (spec.every === 'hours' && spec.interval * 60 < floor)) {
    throw new ValidationError(`Schedules can run at most every ${floor} minutes`)
  }
  if (spec.every === 'cron') {
    if (spec.expression.trim().split(/\s+/).length !== 5) throw new ValidationError('Cron expression must have five fields')
    try {
      const cursor = parseExpression(spec.expression, { currentDate: new Date(), tz: 'UTC' })
      let previous = cursor.next().getTime()
      for (let index = 0; index < 50; index++) {
        const next = cursor.next().getTime()
        if (next - previous < floor * 60_000) throw new ValidationError(`Schedules can run at most every ${floor} minutes`)
        previous = next
      }
    } catch (error) {
      if (error instanceof ValidationError) throw error
      throw new ValidationError(`Invalid cron expression: ${String(error)}`)
    }
  }
}

export function latestDueFireTime(spec: ScheduleSpec, timezone: string, nextFireAt: Date, now: Date): Date {
  if (nextFireAt.getTime() > now.getTime() || spec.every === 'once') return nextFireAt
  if (spec.every === 'minutes' || spec.every === 'hours') {
    const step = spec.interval * (spec.every === 'minutes' ? 60_000 : 3_600_000)
    return new Date(nextFireAt.getTime() + Math.floor((now.getTime() - nextFireAt.getTime()) / step) * step)
  }
  if (spec.every === 'cron') {
    const cursor = parseExpression(spec.expression, { currentDate: new Date(now.getTime() + 1), tz: 'UTC' })
    const previous = cursor.prev().toDate()
    return previous.getTime() >= nextFireAt.getTime() ? previous : nextFireAt
  }
  let latest = nextFireAt
  while (true) {
    const next = nextFireTime(spec, timezone, latest)
    if (next.getTime() > now.getTime()) return latest
    latest = next
  }
}

export async function syncFlowSchedule(flow: FlowDoc): Promise<void> {
  const { schedules } = await getCollections()
  const schedule = scheduleOf(flow.trigger)
  if (!schedule || !flow.enabled || flow.state !== 'enabled') {
    await schedules.deleteOne({ _id: flow._id })
    return
  }
  checkScheduleFloor(schedule.spec)
  const now = new Date()
  const existing = await schedules.findOne({ _id: flow._id })
  const unchanged = existing && JSON.stringify(existing.spec) === JSON.stringify(schedule.spec)
  const nextFireAt = unchanged ? existing.nextFireAt : nextFireTime(schedule.spec, schedule.timezone, now)
  await schedules.updateOne(
    { _id: flow._id },
    { $set: { accountId: flow.accountId, spec: schedule.spec, timezone: 'UTC', nextFireAt, updatedAt: now }, $unset: unchanged ? {} : { leaseUntil: '', leaseToken: '' } },
    { upsert: true },
  )
}

export async function removeFlowSchedule(flowId: string): Promise<void> {
  const { schedules } = await getCollections()
  await schedules.deleteOne({ _id: flowId })
}

export async function nextRunTimes(flow: FlowDoc, count = 3): Promise<string[]> {
  const schedule = scheduleOf(flow.trigger)
  if (!schedule) return []
  const { schedules } = await getCollections()
  const row = await schedules.findOne({ _id: flow._id })
  const times: Date[] = []
  let cursor = row ? new Date(row.nextFireAt.getTime() - 1) : new Date()
  for (let index = 0; index < count; index++) {
    cursor = nextFireTime(schedule.spec, schedule.timezone, cursor)
    if (cursor.getTime() === NEVER.getTime()) break
    times.push(cursor)
  }
  return times.map((time) => time.toISOString())
}
