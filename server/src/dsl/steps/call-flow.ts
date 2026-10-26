import { defineStep } from './define'

export const callFlowStep = defineStep({
  kind: 'callFlow',
  label: 'Run another flow',
  description: 'Start a flow that uses the "Called by another flow" trigger',
  baseName: 'runFlow',
  palette: { label: 'Run another flow', create: () => ({ kind: 'callFlow', flowId: '', input: {}, wait: true }) },
  fields: {
    flowId: { type: 'text', label: 'Flow to run', required: true, max: 100 },
    input: { type: 'record', label: 'Input' },
    wait: { type: 'boolean', label: 'When it starts', trueLabel: 'Wait for it to finish and use its results', falseLabel: 'Carry on straight away' },
  },
  children: [],
  layout: 'single',
  kindLabel: () => 'Run another flow',
  title: (step, lookups) => lookups.flowName?.(step.flowId) ?? 'Choose a flow',
  refine: (step, { flowId }) => (flowId && step.flowId === flowId ? 'A flow cannot run itself' : undefined),
})
