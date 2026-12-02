import { formInputsOf, stepDefinition } from '@dsl'
import { FieldInput } from '../components/fields/FieldForm'
import { Modal } from '../components/Modal'
import { OutputColumn, SettingsColumn } from '../components/ReadOnly'
import { InsertProvider, TokenInput } from '../components/TokenInput'
import type { StepEditorProps } from './shared'

const definition = stepDefinition('callFlow')

export function CallFlowEditor({ step, flow, flows, update, nameField, inputColumn, deleteButton, onClose }: StepEditorProps<'callFlow'>) {
  const callable = flows.filter((candidate) => candidate.trigger.type === 'flow.called' && candidate._id !== flow._id)
  const target = callable.find((candidate) => candidate._id === step.flowId)
  const fields = target ? (formInputsOf(target.trigger) ?? []) : []
  const setValue = (key: string, value: unknown) =>
    update((old) => {
      const input = { ...old.input }
      if (value === undefined) delete input[key]
      else input[key] = value
      return { ...old, input }
    })
  return (
    <InsertProvider>
      <Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
        <div className="modal-body">
          {inputColumn}
          <SettingsColumn>
            {nameField}
            <label className="field">
              <span className="field-label">
                {definition.fields.flowId.label}
                <span className="required">*</span>
              </span>
              <select value={step.flowId} onChange={(event) => update((old) => ({ ...old, flowId: event.target.value, input: {} }))}>
                <option value="">{callable.length ? 'Choose a flow…' : 'No flow can be called yet'}</option>
                {callable.map((candidate) => (
                  <option key={candidate._id} value={candidate._id}>
                    {candidate.name}
                  </option>
                ))}
              </select>
              {callable.length === 0 ? <span className="field-help">Create a flow with the "Called by another flow" trigger first.</span> : null}
            </label>
            {fields.map((field) => (
              <div className="field" key={field.key}>
                <span className="field-label">
                  {field.label}
                  {field.required ? <span className="required">*</span> : null}
                </span>
                <TokenInput value={step.input[field.key]} onChange={(value) => setValue(field.key, value)} placeholder="Type a value, or drag data from the left" />
              </div>
            ))}
            {target && fields.length === 0 ? <div className="muted">This flow does not ask for any information.</div> : null}
            <label className="field">
              <span className="field-label">{definition.fields.wait.label}</span>
              <FieldInput spec={definition.fields.wait} value={step.wait} onChange={(value) => update((old) => ({ ...old, wait: Boolean(value) }))} />
            </label>
          </SettingsColumn>
          <OutputColumn>
            <div className="col-title">Output</div>
            <div className="muted">
              {step.wait ? `Later steps can use the other flow's results under "${step.name} › outputs". If that flow fails, this step fails too.` : 'Later steps get the id of the run that was started. This flow does not wait for it.'}
            </div>
          </OutputColumn>
        </div>
      </Modal>
    </InsertProvider>
  )
}
