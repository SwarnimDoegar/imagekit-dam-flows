import { stepDefinition } from '@dsl'
import { FieldForm } from '../components/fields/FieldForm'
import { Modal } from '../components/Modal'
import { OutputColumn, SettingsColumn } from '../components/ReadOnly'
import type { StepEditorProps } from './shared'

const splitDefinition = stepDefinition('splitOut')
const aggregateDefinition = stepDefinition('aggregate')

export function SplitOutEditor({ step, update, nameField, inputColumn, deleteButton, onClose }: StepEditorProps<'splitOut'>) {
  return <Modal title={splitDefinition.label} subtitle={splitDefinition.description} onClose={onClose} actions={deleteButton}>
    <div className="modal-body">
      {inputColumn}
      <SettingsColumn>{nameField}<FieldForm fields={splitDefinition.fields} value={step} onChange={(next) => update((old) => ({ ...old, ...next, kind: 'splitOut', name: old.name }))} /></SettingsColumn>
      <OutputColumn><div className="col-title">Output</div><div className="muted">Each array element becomes one item. Later steps can read its parent step outputs.</div></OutputColumn>
    </div>
  </Modal>
}

export function AggregateEditor({ step, update, nameField, inputColumn, deleteButton, onClose }: StepEditorProps<'aggregate'>) {
  return <Modal title={aggregateDefinition.label} subtitle={aggregateDefinition.description} onClose={onClose} actions={deleteButton}>
    <div className="modal-body">
      {inputColumn}
      <SettingsColumn>{nameField}<FieldForm fields={aggregateDefinition.fields} value={step} onChange={(next) => update((old) => ({ ...old, ...next, kind: 'aggregate', name: old.name }))} /></SettingsColumn>
      <OutputColumn><div className="col-title">Output</div><div className="muted">The values become one array. Later steps run for the first item.</div></OutputColumn>
    </div>
  </Modal>
}
