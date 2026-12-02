import { DAY_NAMES } from '@dsl'
import type { ScheduleSpec } from '@dsl'
import { CheckboxGroup } from '../ValueEditors'

export function ScheduleInput({ value, onChange }: { value: ScheduleSpec; onChange: (schedule: ScheduleSpec) => void }) {
  const setEvery = (every: ScheduleSpec['every']) => {
    if (every === 'once') onChange({ every, at: new Date(Date.now() + 3_600_000).toISOString() })
    else if (every === 'minutes') onChange({ every, interval: 15 })
    else if (every === 'hours') onChange({ every, interval: 1 })
    else if (every === 'cron') onChange({ every, expression: '0 9 * * *' })
    else if (every === 'day') onChange({ every, at: '09:00' })
    else if (every === 'month') onChange({ every, at: '09:00', dayOfMonth: 1 })
    else onChange({ every, at: '09:00', days: [1] })
  }
  return (
    <>
      <div className="row">
        <select value={value.every} onChange={(event) => setEvery(event.target.value as ScheduleSpec['every'])}>
          <option value="once">Once</option>
          <option value="minutes">Every few minutes</option>
          <option value="hours">Every few hours</option>
          <option value="day">Every day</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
          <option value="cron">Advanced cron</option>
        </select>
        {value.every === 'minutes' || value.every === 'hours' ? (
          <div className="row compact">
            <span className="muted">every</span>
            <input type="number" min={1} value={value.interval} onChange={(event) => onChange({ ...value, interval: Number(event.target.value) })} />
            <span className="muted">{value.every}</span>
          </div>
        ) : value.every === 'once' ? (
          <input type="datetime-local" value={value.at.slice(0, 16)} onChange={(event) => onChange({ every: 'once', at: `${event.target.value}:00Z` })} />
        ) : value.every === 'cron' ? (
          <input type="text" value={value.expression} onChange={(event) => onChange({ every: 'cron', expression: event.target.value })} placeholder="0 9 * * *" />
        ) : (
          <div className="row compact">
            <span className="muted">at</span>
            <input type="time" value={value.at} onChange={(event) => onChange({ ...value, at: event.target.value })} />
            <span className="muted">UTC</span>
          </div>
        )}
      </div>
      {value.every === 'week' ? (
        <CheckboxGroup options={DAY_NAMES.map((day, index) => ({ label: day.slice(0, 3), value: index }))} value={value.days} onChange={(days) => onChange({ ...value, days: (days as number[] | undefined) ?? [] })} />
      ) : null}
      {value.every === 'month' ? <label className="row compact">Day of month <input type="number" min={1} max={31} value={value.dayOfMonth} onChange={(event) => onChange({ ...value, dayOfMonth: Number(event.target.value) })} /></label> : null}
      {value.every === 'once' || value.every === 'cron' ? <span className="muted">UTC</span> : null}
    </>
  )
}
