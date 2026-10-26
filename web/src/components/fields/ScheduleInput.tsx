import { DAY_NAMES } from '@dsl'
import type { ScheduleSpec } from '@dsl'
import { CheckboxGroup } from '../ValueEditors'

export function ScheduleInput({ value, onChange }: { value: ScheduleSpec; onChange: (schedule: ScheduleSpec) => void }) {
  const setEvery = (every: ScheduleSpec['every']) => {
    if (every === 'minutes') onChange({ every, interval: 15 })
    else if (every === 'hours') onChange({ every, interval: 1 })
    else if (every === 'day') onChange({ every, at: 'at' in value ? value.at : '09:00' })
    else onChange({ every, at: 'at' in value ? value.at : '09:00', days: [1] })
  }
  return (
    <>
      <div className="row">
        <select value={value.every} onChange={(event) => setEvery(event.target.value as ScheduleSpec['every'])}>
          <option value="minutes">Every few minutes</option>
          <option value="hours">Every few hours</option>
          <option value="day">Every day</option>
          <option value="week">Every week</option>
        </select>
        {value.every === 'minutes' || value.every === 'hours' ? (
          <div className="row compact">
            <span className="muted">every</span>
            <input type="number" min={1} value={value.interval} onChange={(event) => onChange({ ...value, interval: Number(event.target.value) })} />
            <span className="muted">{value.every}</span>
          </div>
        ) : (
          <div className="row compact">
            <span className="muted">at</span>
            <input type="time" value={value.at} onChange={(event) => onChange({ ...value, at: event.target.value })} />
          </div>
        )}
      </div>
      {value.every === 'week' ? (
        <CheckboxGroup options={DAY_NAMES.map((day, index) => ({ label: day.slice(0, 3), value: index }))} value={value.days} onChange={(days) => onChange({ ...value, days: (days as number[] | undefined) ?? [] })} />
      ) : null}
    </>
  )
}
