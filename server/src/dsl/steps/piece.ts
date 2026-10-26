import { defineStep } from './define'

export const pieceStep = defineStep({
  kind: 'piece',
  label: 'Action',
  description: 'Run an action of a connected service',
  baseName: 'step',
  fields: {
    piece: { type: 'text', label: 'Service', required: true, max: 100 },
    action: { type: 'text', label: 'Action', required: true, max: 100 },
    connectionId: { type: 'text', label: 'Account', max: 100 },
    input: { type: 'record', label: 'Input' },
  },
  children: [],
  layout: 'single',
  kindLabel: (step, lookups) => lookups.pieceName?.(step.piece) ?? step.piece,
  title: (step, lookups) => lookups.actionName?.(step.piece, step.action) ?? step.action,
})
