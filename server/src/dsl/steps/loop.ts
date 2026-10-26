import { defineStep } from './define'

export const loopStep = defineStep({
  kind: 'loop',
  label: 'Loop',
  description: 'Repeat steps once for every item in a list',
  baseName: 'loop',
  palette: { label: 'Loop', create: () => ({ kind: 'loop', items: '', steps: [] }) },
  fields: { items: { type: 'template', label: 'Repeat for every item in', required: true } },
  children: [{ key: 'steps', label: 'each item' }],
  layout: 'repeat',
  loopItems: (step) => step.items,
  kindLabel: () => 'Loop',
  title: (step) => step.name,
})
