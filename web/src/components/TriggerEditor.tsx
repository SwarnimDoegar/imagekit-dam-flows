import { useContext, useEffect, useState } from 'react'
import { definitionFor, describeSchedule, formInputsOf, scheduleOf, TRIGGER_GROUPS, TRIGGER_LIST } from '@dsl'
import type { InputField, MediaFile, TestSetup, TriggerConfig, TriggerType } from '@dsl'
import { api } from '../api'
import { TriggerGlyph } from '../icons'
import { defaultTrigger } from '../triggers'
import type { Flow } from '../types'
import type { SampleData } from '../variables'
import { DataView } from './DataView'
import { Field, FieldForm } from './fields/FieldForm'
import { Modal } from './Modal'
import { OutputColumn, ReadOnlyRun, SettingsColumn } from './ReadOnly'

type Props = {
  flow: Flow
  sample: SampleData
  test: TestSetup
  onFlow: (flow: Flow) => void
  onTest: (test: TestSetup) => void
  onClose: () => void
}

type ExtraProps = { flow: Flow; trigger: TriggerConfig }

function InputValues({ fields, values, onChange }: { fields: InputField[]; values: Record<string, unknown>; onChange: (values: Record<string, unknown>) => void }) {
  if (fields.length === 0) return null
  return (
    <div className="test-form">
      {fields
        .filter((field) => field.key)
        .map((field) => (
          <Field key={field.key} label={field.label || field.key} required={field.required}>
            {field.type === 'yesno' ? (
              <label className="switch">
                <input type="checkbox" checked={Boolean(values[field.key])} onChange={(event) => onChange({ ...values, [field.key]: event.target.checked })} />
                <span>{values[field.key] ? 'Yes' : 'No'}</span>
              </label>
            ) : (
              <input
                type={field.type === 'number' ? 'number' : 'text'}
                placeholder={field.type === 'folder' ? '/products/' : ''}
                value={values[field.key] === undefined ? '' : String(values[field.key])}
                onChange={(event) => onChange({ ...values, [field.key]: field.type === 'number' && event.target.value !== '' ? Number(event.target.value) : event.target.value })}
              />
            )}
          </Field>
        ))}
    </div>
  )
}

function SearchPreview({ trigger }: ExtraProps) {
  const [preview, setPreview] = useState<{ total: number; files: MediaFile[] } | { error: string } | null>(null)
  if (trigger.type !== 'search.scheduled') return null
  return (
    <div className="row">
      <button
        className="btn btn-outline"
        onClick={async () => {
          try {
            setPreview(await api<{ total: number; files: MediaFile[] }>('POST', '/v1/media/search', { query: trigger.query, limit: trigger.limit }))
          } catch (error) {
            setPreview({ error: (error as Error).message })
          }
        }}
      >
        Check matches now
      </button>
      {preview && 'total' in preview ? (
        <span className="muted">
          {preview.total} file{preview.total === 1 ? '' : 's'} match{preview.total === 1 ? 'es' : ''}
          {preview.files.length ? `: ${preview.files.slice(0, 3).map((file) => file.name).join(', ')}${preview.total > 3 ? '…' : ''}` : ''}
        </span>
      ) : null}
      {preview && 'error' in preview ? <span className="error-text">{preview.error}</span> : null}
    </div>
  )
}

function WebhookAddress({ flow }: ExtraProps) {
  const [copied, setCopied] = useState(false)
  return (
    <Field label="Webhook URL" help="Send a POST request with a JSON body. Keep the URL private: anyone with it can start the flow.">
      {flow.webhookUrl ? (
        <div className="row">
          <input readOnly value={flow.webhookUrl} />
          <button
            className="btn btn-outline"
            onClick={() => {
              void navigator.clipboard?.writeText(flow.webhookUrl ?? '')
              setCopied(true)
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      ) : (
        <span className="muted">Save the flow to get its URL.</span>
      )}
    </Field>
  )
}

const TRIGGER_EXTRAS: Partial<Record<TriggerType, (props: ExtraProps) => JSX.Element | null>> = {
  'search.scheduled': SearchPreview,
  webhook: WebhookAddress,
}

function FilePicker({ files, selected, multiple, onChange }: { files: MediaFile[] | null; selected: MediaFile[]; multiple: boolean; onChange: (files: MediaFile[]) => void }) {
  if (files === null) return <div className="muted">Loading files…</div>
  if (files.length === 0) return <div className="muted">No files in the Media Library yet. An example file is used instead.</div>
  const ids = new Set(selected.map((file) => file.fileId))
  return (
    <div className="file-picker">
      {files.map((file) => (
        <label key={file.fileId} className={`file-option ${ids.has(file.fileId) ? 'is-on' : ''}`}>
          <input
            type={multiple ? 'checkbox' : 'radio'}
            name="test-file"
            checked={ids.has(file.fileId)}
            onChange={(event) => {
              if (!multiple) onChange([file])
              else onChange(event.target.checked ? [...selected, file] : selected.filter((item) => item.fileId !== file.fileId))
            }}
          />
          {file.fileType === 'image' ? <img src={`${file.url}?tr=w-80,h-80`} alt="" /> : <span className="file-icon" />}
          <span className="file-option-text">
            <span>{file.name}</span>
            <span className="muted">{file.folder}</span>
          </span>
        </label>
      ))}
    </div>
  )
}

export function TriggerEditor({ flow, sample, test, onFlow, onTest, onClose }: Props) {
  const trigger = flow.trigger
  const definition = definitionFor(trigger)
  const [files, setFiles] = useState<MediaFile[] | null>(null)
  const setTrigger = (next: TriggerConfig) => onFlow({ ...flow, trigger: next })
  const Extra = TRIGGER_EXTRAS[trigger.type]
  const schedule = scheduleOf(trigger)
  const formInputs = formInputsOf(trigger)
  const pickMany = definition.pickManyFiles?.(trigger as never) ?? false
  const readOnly = Boolean(useContext(ReadOnlyRun))
  const options = TRIGGER_LIST.filter((option) => !readOnly || option.type === trigger.type)

  useEffect(() => {
    if (!readOnly && definition.usesFiles && files === null) {
      api<MediaFile[]>('GET', '/v1/media/files').then(setFiles, () => setFiles([]))
    }
  }, [readOnly, definition.usesFiles, files])

  return (
    <Modal title="Trigger" subtitle="What starts this flow" glyph={<TriggerGlyph type={trigger.type} />} onClose={onClose}>
      <div className="modal-body two-col">
        <SettingsColumn>
          {TRIGGER_GROUPS.filter((group) => options.some((option) => option.group === group)).map((group) => (
            <div key={group} className="trigger-group">
              <div className="trigger-group-title">{group}</div>
              <div className="trigger-cards">
                {options.filter((option) => option.group === group).map((option) => (
                  <button key={option.type} className={`trigger-card ${trigger.type === option.type ? 'is-on' : ''}`} onClick={() => trigger.type !== option.type && setTrigger(defaultTrigger(option.type))}>
                    <TriggerGlyph type={option.type} size="sm" />
                    <span className="trigger-card-text">
                      <strong>{option.title}</strong>
                      <span className="muted">{option.description}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))}

          <div className="section-title">Settings</div>
          <FieldForm fields={definition.fields} value={trigger as unknown as Record<string, unknown>} onChange={(next) => setTrigger({ ...(next as TriggerConfig), type: trigger.type } as TriggerConfig)} />
          {Extra ? <Extra flow={flow} trigger={trigger} /> : null}
          {Object.keys(definition.fields).length === 0 && !Extra ? <div className="muted">Nothing to set up.</div> : null}
        </SettingsColumn>

        <OutputColumn>
          <div className="col-title">Test data</div>
          {schedule ? (
            <div className="next-runs">
              <span className="field-label">{describeSchedule(schedule.spec, schedule.timezone)}</span>
              {flow.nextRuns?.length ? (
                <span className="muted">Next: {flow.nextRuns.map((time) => new Date(time).toLocaleString()).join(' · ')}</span>
              ) : (
                <span className="muted">{flow.enabled ? 'Save the flow to see the next run times.' : 'The flow is turned off, so it will not run.'}</span>
              )}
            </div>
          ) : null}
          {formInputs ? <InputValues fields={formInputs} values={test.inputs} onChange={(inputs) => onTest({ ...test, inputs })} /> : null}
          {definition.usesFiles ? (
            <Field label={pickMany ? 'Test with these files' : 'Test with this file'}>
              <FilePicker files={files} selected={test.files} multiple={pickMany} onChange={(picked) => onTest({ ...test, files: picked })} />
            </Field>
          ) : null}
          <div className="section-title">What the steps receive</div>
          {sample.item !== undefined ? <DataView value={sample.item} /> : <div className="muted">No data yet.</div>}
          <div className="section-title">Run details</div>
          {sample.trigger !== undefined ? <DataView value={sample.trigger} /> : <div className="muted">No data yet.</div>}
        </OutputColumn>
      </div>
    </Modal>
  )
}
