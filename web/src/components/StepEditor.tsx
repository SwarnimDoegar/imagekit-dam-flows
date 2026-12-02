import { Trash2 } from 'lucide-react'
import { useContext, useMemo } from 'react'
import type { Step, StepKind } from '@dsl'
import { StepGlyph } from '../icons'
import { STEP_EDITORS, type StepEditorProps as KindEditorProps } from '../steps'
import { getStep, InsertTarget, StepPath, updateAt } from '../tree'
import type { CatalogPiece, Connection, Flow } from '../types'
import { dataRoots, SampleData } from '../variables'
import { DataTree } from './DataTree'
import { ModalGlyph } from './Modal'
import { ReadOnlyRun } from './ReadOnly'

type StepEditorProps = {
  flow: Flow
  path: StepPath
  sample: SampleData
  catalog: CatalogPiece[]
  flows: Flow[]
  connections: Connection[]
  onFlow: (flow: Flow) => void
  onClose: () => void
  onDelete: () => void
  onTarget: (target: InsertTarget, label: string) => void
  onTested: (stepName: string, output: unknown) => void
}

function NameField({ step, onRename }: { step: Step; onRename: (name: string) => void }) {
  return (
    <label className="name-field">
      <span className="muted">Step name</span>
      <input value={step.name} onChange={(event) => onRename(event.target.value.replace(/[^A-Za-z0-9_]/g, '_'))} />
    </label>
  )
}

export function StepEditor({ flow, path, sample, catalog, flows, connections, onFlow, onClose, onDelete, onTarget, onTested }: StepEditorProps) {
  const step = getStep(flow.steps, path)
  const roots = useMemo(() => dataRoots(flow, path, sample), [flow, path, sample])
  const readOnly = useContext(ReadOnlyRun)
  if (!step) return null

  const update = (patch: (step: Step) => Step) => {
    if (!readOnly) onFlow({ ...flow, steps: updateAt(flow.steps, path, patch) })
  }
  const rename = (name: string) => {
    if (readOnly) return
    const layout = { ...(flow.layout ?? {}) }
    if (layout[step.name]) {
      layout[name] = layout[step.name]
      delete layout[step.name]
    }
    onFlow({ ...flow, layout, steps: updateAt(flow.steps, path, (old) => ({ ...old, name })) })
  }
  const Editor = STEP_EDITORS[step.kind] as React.ComponentType<KindEditorProps<StepKind>>
  return (
    <ModalGlyph.Provider value={<StepGlyph step={step} catalog={catalog} />}>
      <Editor
        step={step}
        flow={flow}
        path={path}
        sample={sample}
        catalog={catalog}
        flows={flows}
        connections={connections}
        update={update as KindEditorProps<StepKind>['update']}
        nameField={<NameField step={step} onRename={rename} />}
        inputColumn={
          readOnly ? (
            readOnly.input
          ) : (
            <div className="modal-col input-col">
              <div className="col-title">Input</div>
              <div className="muted col-help">Drag a field onto a setting, or click a setting and then click a field.</div>
              <DataTree roots={roots} />
            </div>
          )
        }
        deleteButton={
          readOnly ? null : (
            <button className="ghost danger-text" onClick={onDelete}>
              <Trash2 />
              Delete step
            </button>
          )
        }
        onClose={onClose}
        onTarget={onTarget}
        onTested={onTested}
      />
    </ModalGlyph.Provider>
  )
}
