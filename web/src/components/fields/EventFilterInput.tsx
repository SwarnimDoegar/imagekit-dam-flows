import type { ConditionOperator, EventFilter, Option } from '@dsl'

const OPERATORS: Option<ConditionOperator>[] = [
  { value: 'equals', label: 'is' },
  { value: 'not_equals', label: 'is not' },
  { value: 'contains', label: 'contains' },
  { value: 'exists', label: 'is not empty' },
]

export function EventFilterInput({ value, paths, onChange }: { value?: EventFilter; paths: Option[]; onChange: (filter?: EventFilter) => void }) {
  return (
    <div className="row">
      <select value={value?.path ?? ''} onChange={(event) => onChange(event.target.value ? { path: event.target.value, operator: value?.operator ?? 'contains', value: value?.value } : undefined)}>
        <option value="">Always</option>
        {paths.map((path) => (
          <option key={path.value} value={path.value}>
            {path.label}
          </option>
        ))}
      </select>
      {value ? (
        <>
          <select value={value.operator} onChange={(event) => onChange({ ...value, operator: event.target.value as ConditionOperator })}>
            {OPERATORS.map((operator) => (
              <option key={operator.value} value={operator.value}>
                {operator.label}
              </option>
            ))}
          </select>
          {value.operator !== 'exists' ? <input value={value.value ?? ''} onChange={(event) => onChange({ ...value, value: event.target.value })} /> : null}
        </>
      ) : null}
    </div>
  )
}
