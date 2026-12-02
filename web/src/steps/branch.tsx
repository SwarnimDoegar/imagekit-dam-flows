import { compareValues, CONDITION_OPERATORS, stepDefinition } from '@dsl'
import type { ConditionOperator } from '@dsl'
import { DataView } from '../components/DataView'
import { Modal } from '../components/Modal'
import { OutputColumn, SettingsColumn } from '../components/ReadOnly'
import { InsertProvider, TokenInput } from '../components/TokenInput'
import { preview, sampleContext, type StepEditorProps } from './shared'

const definition = stepDefinition('branch')

const safeCompare = (operator: ConditionOperator, left: unknown, right: unknown) => {
  try {
    return compareValues(operator, left, right)
  } catch {
    return false
  }
}

export function BranchEditor({ step, flow, path, sample, update, nameField, inputColumn, deleteButton, onClose, onTarget }: StepEditorProps<'branch'>) {
  const setCondition = (key: 'left' | 'operator' | 'right', value: unknown) => update((old) => ({ ...old, condition: { ...old.condition, [key]: value } }))
  const context = sampleContext(flow, path, sample)
  const left = preview(step.condition.left, context)
  const right = preview(step.condition.right, context)
  const ready = step.condition.left !== undefined && step.condition.left !== ''
  const matched = safeCompare(step.condition.operator, left, right)
  return (
    <InsertProvider>
      <Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
        <div className="modal-body">
          {inputColumn}
          <SettingsColumn>
            {nameField}
            <div className="condition">
              <span className="condition-word">Take the "then" path if</span>
              <TokenInput value={step.condition.left} onChange={(value) => setCondition('left', value ?? '')} placeholder="Drag a value from the left" />
              <select value={step.condition.operator} onChange={(event) => setCondition('operator', event.target.value)}>
                {CONDITION_OPERATORS.map((operator) => (
                  <option key={operator.value} value={operator.value}>
                    {operator.label}
                  </option>
                ))}
              </select>
              {step.condition.operator !== 'exists' ? <TokenInput value={step.condition.right} onChange={(value) => setCondition('right', value ?? '')} placeholder="A value, for example 100" /> : null}
              <span className="condition-word muted">Otherwise take the "else" path.</span>
            </div>
            <div className="row">
              {definition.children.map((child) => (
                <button
                  key={child.key}
                  onClick={() => {
                    onTarget({ listPath: [...path, child.key], index: (step[child.key as 'then' | 'else'] ?? []).length }, `the "${child.label}" path of ${step.name}`)
                    onClose()
                  }}
                >
                  Add a step to "{child.label}"
                </button>
              ))}
            </div>
          </SettingsColumn>
          <OutputColumn>
            <div className="col-title">Check</div>
            {ready ? (
              <div className="check-result">
                <div className="muted">With the test data:</div>
                <div>
                  <strong>
                    <DataView value={left} />
                  </strong>{' '}
                  {CONDITION_OPERATORS.find((operator) => operator.value === step.condition.operator)?.label}{' '}
                  {step.condition.operator !== 'exists' ? (
                    <strong>
                      <DataView value={right} />
                    </strong>
                  ) : null}
                </div>
                <div className={`status ${matched ? 'status-succeeded' : 'status-failed'}`}>goes to "{matched ? 'then' : 'else'}"</div>
              </div>
            ) : (
              <div className="muted">Set a value to see which path the test data takes.</div>
            )}
          </OutputColumn>
        </div>
      </Modal>
    </InsertProvider>
  )
}
