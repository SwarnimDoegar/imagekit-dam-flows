import { useContext, useState } from 'react'
import { stepDefinition } from '@dsl'
import { api } from '../api'
import { DataView } from '../components/DataView'
import { Field, FieldInput } from '../components/fields/FieldForm'
import { Modal } from '../components/Modal'
import { OutputColumn, ReadOnlyRun, SettingsColumn } from '../components/ReadOnly'
import { HIDDEN_TYPES, PropField } from '../components/PropField'
import { InsertProvider } from '../components/TokenInput'
import { sampleContext, type StepEditorProps } from './shared'

type TestResult = { status: string; output?: unknown; error?: string }

const { onError: onErrorField, detached: detachedField } = stepDefinition('piece').fields

export function PieceEditor({ step, flow, path, sample, catalog, connections, update, nameField, inputColumn, deleteButton, onClose, onTested }: StepEditorProps<'piece'>) {
  const [shownOptional, setShownOptional] = useState<string[]>([])
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<TestResult | null>(null)
  const readOnly = useContext(ReadOnlyRun)
  const piece = catalog.find((candidate) => candidate.name === step.piece)
  const action = piece?.actions.find((candidate) => candidate.name === step.action)
  const props = Object.entries(action?.props ?? {}).filter(([, prop]) => !HIDDEN_TYPES.has(prop.type))
  const visible = props.filter(([key, prop]) => prop.required || step.input[key] !== undefined || shownOptional.includes(key))
  const hiddenOptional = props.filter(([key]) => !visible.some(([visibleKey]) => visibleKey === key))
  const accounts = connections.filter((connection) => connection.piece === step.piece)
  const setInput = (key: string, value: unknown) =>
    update((old) => {
      const input = { ...old.input }
      if (value === undefined) delete input[key]
      else input[key] = value
      return { ...old, input }
    })
  const lastOutput = sample.steps[step.name]

  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      const response = await api<TestResult>('POST', '/v1/test-step', { flowId: flow._id, step, context: sampleContext(flow, path, sample) })
      setResult(response)
      if (response.status === 'succeeded') onTested(step.name, response.output)
    } catch (error) {
      setResult({ status: 'failed', error: (error as Error).message })
    } finally {
      setTesting(false)
    }
  }

  return (
    <InsertProvider>
      <Modal title={action?.displayName ?? step.action} subtitle={piece?.displayName} icon={piece?.logoUrl} onClose={onClose} actions={deleteButton}>
        <div className="modal-body">
          {inputColumn}
          <SettingsColumn>
            <div className="muted">{action?.description}</div>
            {nameField}
            {piece?.needsConnection ? (
              <label className="field">
                <span className="field-label">
                  Account<span className="required">*</span>
                </span>
                <select value={step.connectionId ?? ''} onChange={(event) => update((old) => ({ ...old, connectionId: event.target.value || undefined }))}>
                  <option value="">{accounts.length ? 'Choose an account…' : 'No account connected yet'}</option>
                  {accounts.map((connection) => (
                    <option key={connection._id} value={connection._id}>
                      {connection.name}
                      {connection.status === 'needs_reconnect' ? ' (needs reconnecting)' : ''}
                    </option>
                  ))}
                </select>
                {accounts.length === 0 && !readOnly ? (
                  <span className="field-help">
                    Connect one under <a href="#/connections">Connections</a>.
                  </span>
                ) : null}
              </label>
            ) : null}
            {visible.map(([key, prop]) => (
              <PropField
                key={`${step.name}-${key}`}
                name={key}
                prop={prop}
                value={step.input[key]}
                onChange={(value) => setInput(key, value)}
                live={{ piece: step.piece, action: step.action, connectionId: step.connectionId, input: step.input }}
                onRemove={
                  prop.required
                    ? undefined
                    : () => {
                        setInput(key, undefined)
                        setShownOptional(shownOptional.filter((item) => item !== key))
                      }
                }
              />
            ))}
            {visible.length === 0 ? <div className="muted">This action has no required settings.</div> : null}
            {hiddenOptional.length > 0 ? (
              <select className="add-option" value="" onChange={(event) => event.target.value && setShownOptional([...shownOptional, event.target.value])}>
                <option value="">+ Add option ({hiddenOptional.length} available)</option>
                {hiddenOptional.map(([key, prop]) => (
                  <option key={key} value={key}>
                    {prop.displayName ?? key}
                  </option>
                ))}
              </select>
            ) : null}
            <div className="section-title">Run options</div>
            <Field label={onErrorField.label}>
              <FieldInput spec={onErrorField} value={step.onError ?? 'fail'} onChange={(value) => update((old) => ({ ...old, onError: value === 'continue' ? 'continue' : 'fail' }))} />
            </Field>
            <Field label={detachedField.label} help={step.detached ? 'Later steps cannot use what this step returns.' : undefined}>
              <label className="switch">
                <input type="checkbox" checked={Boolean(step.detached)} onChange={(event) => update((old) => ({ ...old, detached: event.target.checked }))} />
                <span>{detachedField.type === 'boolean' ? (step.detached ? detachedField.trueLabel : detachedField.falseLabel) : null}</span>
              </label>
            </Field>
          </SettingsColumn>
          <OutputColumn>
            <div className="col-title">
              Output
              <button className="primary" disabled={testing} onClick={() => void test()}>
                {testing ? 'Testing…' : 'Test step'}
              </button>
            </div>
            <div className="muted col-help">Runs only this step, with the input shown on the left.</div>
            {result?.status === 'failed' ? <div className="banner error">{result.error}</div> : null}
            {result?.status === 'succeeded' ? <DataView value={result.output} /> : null}
            {!result && lastOutput !== undefined ? (
              <>
                <div className="muted">From the last run:</div>
                <DataView value={lastOutput} />
              </>
            ) : null}
            {!result && lastOutput === undefined ? <div className="muted">Test the step to see what it returns.</div> : null}
          </OutputColumn>
        </div>
      </Modal>
    </InsertProvider>
  )
}
