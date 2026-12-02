import { defineStep } from './define'

export const aggregateStep = defineStep({
  kind: 'aggregate',
  label: 'Aggregate',
  description: 'Collect values from all current items into one list',
  baseName: 'aggregate',
  palette: { label: 'Aggregate', create: () => ({ kind: 'aggregate', field: '' }) },
  fields: { field: { type: 'template', label: 'Value from each item', required: true } },
  children: [],
  layout: 'single',
  kindLabel: () => 'Aggregate',
  title: (step) => step.name,
})
