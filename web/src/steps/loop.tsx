import { stepDefinition } from '@dsl'
import { DataView } from '../components/DataView'
import { Modal } from '../components/Modal'
import { OutputColumn, SettingsColumn } from '../components/ReadOnly'
import { InsertProvider, TokenInput } from '../components/TokenInput'
import { afterTarget } from '../tree'
import { preview, sampleContext, type StepEditorProps } from './shared'

const definition = stepDefinition('loop')

export function LoopEditor({ step, flow, path, sample, update, nameField, inputColumn, deleteButton, onClose, onTarget }: StepEditorProps<'loop'>) {
  const items = preview(step.items, sampleContext(flow, path, sample))
  const body = definition.children[0]
  return (
    <InsertProvider>
      <Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
        <div className="modal-body">
          {inputColumn}
          <SettingsColumn>
            {nameField}
            <div className="field">
              <span className="field-label">
                {definition.fields.items.label}
                <span className="required">*</span>
              </span>
              <TokenInput value={step.items} onChange={(value) => update((old) => ({ ...old, items: String(value ?? '') }))} placeholder="Drag a list from the left" />
              <span className="field-help">Steps inside the loop run once per item. Steps after the loop run once, when every item is done.</span>
            </div>
            <div className="row">
              <button
                onClick={() => {
                  onTarget({ listPath: [...path, body.key], index: step.steps.length }, `inside ${step.name}`)
                  onClose()
                }}
              >
                Add a step inside the loop
              </button>
              <button
                onClick={() => {
                  onTarget(afterTarget(path), `after ${step.name}`)
                  onClose()
                }}
              >
                Add a step after the loop
              </button>
            </div>
          </SettingsColumn>
          <OutputColumn>
            <div className="col-title">Check</div>
            {Array.isArray(items) ? (
              <>
                <div className="muted">With the test data this loop runs {items.length} times, over:</div>
                <DataView value={items} />
              </>
            ) : (
              <div className="muted">Choose a list to see how many times the loop runs.</div>
            )}
          </OutputColumn>
        </div>
      </Modal>
    </InsertProvider>
  )
}
