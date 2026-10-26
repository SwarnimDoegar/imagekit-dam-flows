import { describeDuration, stepDefinition } from '@dsl'
import { FieldForm } from '../components/fields/FieldForm'
import { Modal } from '../components/Modal'
import type { StepEditorProps } from './shared'

const definition = stepDefinition('wait')

export function WaitEditor({ step, update, nameField, deleteButton, onClose }: StepEditorProps<'wait'>) {
  return (
    <Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
      <div className="modal-body two-col">
        <div className="modal-col settings-col">
          {nameField}
          <FieldForm fields={definition.fields} value={step} onChange={(next) => update((old) => ({ ...old, ...next, kind: 'wait', name: old.name }))} />
          <span className="field-help">Up to 30 days. The run pauses here and picks up again on its own, even if our servers restart in between.</span>
        </div>
        <div className="modal-col output-col">
          <div className="col-title">What happens</div>
          <div className="muted">
            The next step starts {step.duration > 0 ? describeDuration(step.duration, step.unit) : 'some time'} after the previous step finishes. The run history shows when the wait started and ended.
          </div>
        </div>
      </div>
    </Modal>
  )
}
