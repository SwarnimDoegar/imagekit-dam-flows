import type { ComponentType } from 'react'
import type { StepKind } from '@dsl'
import { BranchEditor } from './branch'
import { CallFlowEditor } from './call-flow'
import { LoopEditor } from './loop'
import { PieceEditor } from './piece'
import type { StepEditorProps } from './shared'
import { WaitEditor } from './wait'

export type { StepEditorProps } from './shared'

export const STEP_EDITORS: { [K in StepKind]: ComponentType<StepEditorProps<K>> } = {
  piece: PieceEditor,
  branch: BranchEditor,
  loop: LoopEditor,
  wait: WaitEditor,
  callFlow: CallFlowEditor,
}
