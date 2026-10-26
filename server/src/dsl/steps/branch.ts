import { defineStep } from './define'

export const branchStep = defineStep({
  kind: 'branch',
  label: 'Branch',
  description: 'Send the flow down one of two paths',
  baseName: 'branch',
  palette: { label: 'Branch', create: () => ({ kind: 'branch', condition: { left: '', operator: 'equals' as const, right: '' }, then: [], else: [] }) },
  fields: { condition: { type: 'condition', label: 'Condition', required: true } },
  children: [
    { key: 'then', label: 'then' },
    { key: 'else', label: 'else' },
  ],
  layout: 'fork',
  kindLabel: () => 'Branch',
  title: (step) => step.name,
})
