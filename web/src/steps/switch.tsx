import { CONDITION_OPERATORS, stepDefinition } from '@dsl'
import { Modal } from '../components/Modal'
import { OutputColumn, SettingsColumn } from '../components/ReadOnly'
import { InsertProvider, TokenInput } from '../components/TokenInput'
import type { StepEditorProps } from './shared'

const definition = stepDefinition('switch')

export function SwitchEditor({ step, update, nameField, inputColumn, deleteButton, onClose, onTarget, path }: StepEditorProps<'switch'>) {
  const changeRule = (index: number, patch: Partial<(typeof step.rules)[number]>) => update((old) => ({ ...old, rules: old.rules.map((rule, at) => at === index ? { ...rule, ...patch } : rule) }))
  return <InsertProvider><Modal title={definition.label} subtitle={definition.description} onClose={onClose} actions={deleteButton}>
    <div className="modal-body">
      {inputColumn}
      <SettingsColumn>
        {nameField}
        {step.rules.map((rule, index) => <div className="condition" key={index}>
          <label>Rule {index + 1}<input value={rule.name} onChange={(event) => changeRule(index, { name: event.target.value.replace(/[^A-Za-z0-9_]/g, '_') })} /></label>
          <TokenInput value={rule.condition.left} onChange={(value) => changeRule(index, { condition: { ...rule.condition, left: value ?? '' } })} placeholder="Value to test" />
          <select value={rule.condition.operator} onChange={(event) => changeRule(index, { condition: { ...rule.condition, operator: event.target.value as typeof rule.condition.operator } })}>
            {CONDITION_OPERATORS.map((operator) => <option key={operator.value} value={operator.value}>{operator.label}</option>)}
          </select>
          {rule.condition.operator !== 'exists' ? <TokenInput value={rule.condition.right} onChange={(value) => changeRule(index, { condition: { ...rule.condition, right: value ?? '' } })} placeholder="Compare with" /> : null}
          <div className="row">
            <button onClick={() => { onTarget({ listPath: [...path, 'rules', index, 'steps'], index: rule.steps.length }, `the "${rule.name}" path of ${step.name}`); onClose() }}>Add a step to this rule</button>
            <button className="ghost" onClick={() => update((old) => ({ ...old, rules: old.rules.filter((_, at) => at !== index) }))}>Remove rule</button>
          </div>
        </div>)}
        {step.rules.length < 10 ? <button onClick={() => update((old) => {
          let next = old.rules.length + 1
          while (old.rules.some((rule) => rule.name === `rule${next}`)) next += 1
          return { ...old, rules: [...old.rules, { name: `rule${next}`, condition: { left: '', operator: 'equals', right: '' }, steps: [] }] }
        })}>Add rule</button> : null}
        <button onClick={() => { onTarget({ listPath: [...path, 'fallback'], index: step.fallback.length }, `the fallback path of ${step.name}`); onClose() }}>Add a step to fallback</button>
      </SettingsColumn>
      <OutputColumn />
    </div>
  </Modal></InsertProvider>
}
