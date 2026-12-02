import { useContext } from 'react'
import { describeDuration, stepDefinition } from '@dsl'
import { FieldForm } from '../components/fields/FieldForm'
import { Modal } from '../components/Modal'
import { OutputColumn, ReadOnlyRun, SettingsColumn } from '../components/ReadOnly'
import type { StepEditorProps } from './shared'

const definition = stepDefinition('wait')

export function WaitEditor({ step, update, nameField, inputColumn, deleteButton, onClose }: StepEditorProps<'wait'>) {
  const readOnly = useContext(ReadOnlyRun)
  return (
    <Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
      <div className={readOnly ? 'modal-body' : 'modal-body two-col'}>
        {readOnly ? inputColumn : null}
        <SettingsColumn>
          {nameField}
          <FieldForm fields={definition.fields} value={step} onChange={(next) => update((old) => ({ ...old, ...next, kind: 'wait', name: old.name }))} />
        </SettingsColumn>
        <OutputColumn>
          <div className="col-title">What happens</div>
          <div className="muted">
            {step.mode === 'until' ? `Each item resumes at its resolved UTC time: ${step.until ?? ''}.` : `The next step starts ${step.duration && step.duration > 0 ? describeDuration(step.duration, step.unit ?? 'seconds') : 'some time'} after the previous step finishes.`}
          </div>
        </OutputColumn>
      </div>
    </Modal>
  )
}
