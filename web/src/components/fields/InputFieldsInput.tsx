import type { InputField } from '@dsl'

const toKey = (label: string) =>
  label
    .trim()
    .replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ? next.toUpperCase() : ''))
    .replace(/^[^A-Za-z]+/, '')
    .replace(/^./, (first) => first.toLowerCase())
    .slice(0, 40)

export function InputFieldsInput({ value, onChange, noun }: { value: InputField[]; onChange: (fields: InputField[]) => void; noun: string }) {
  const update = (index: number, patch: Partial<InputField>) => onChange(value.map((field, i) => (i === index ? { ...field, ...patch } : field)))
  return (
    <div className="inputs-editor">
      {value.length > 0 ? (
        <div className="inputs-row inputs-head">
          <span>Label</span>
          <span>Type</span>
          <span>Required</span>
          <span />
        </div>
      ) : null}
      {value.map((field, index) => (
        <div className="inputs-row" key={index}>
          <div>
            <input
              value={field.label}
              placeholder="For example Product name"
              onChange={(event) => {
                const label = event.target.value
                const autoKey = !field.key || field.key === toKey(field.label)
                update(index, { label, ...(autoKey ? { key: toKey(label) } : {}) })
              }}
            />
            {field.key ? <span className="field-help">Steps use it as {noun} › {field.key}</span> : null}
          </div>
          <select value={field.type} onChange={(event) => update(index, { type: event.target.value as InputField['type'] })}>
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="yesno">Yes / No</option>
            <option value="folder">Folder</option>
          </select>
          <label className="check">
            <input type="checkbox" checked={field.required} onChange={(event) => update(index, { required: event.target.checked })} />
          </label>
          <button className="icon-button" title="Remove" onClick={() => onChange(value.filter((_, i) => i !== index))}>
            ×
          </button>
        </div>
      ))}
      <button className="btn btn-link add" onClick={() => onChange([...value, { key: '', label: '', type: 'text', required: false }])}>
        + Add a field
      </button>
    </div>
  )
}
