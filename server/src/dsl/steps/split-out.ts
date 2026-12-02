import { defineStep } from './define'

export const splitOutStep = defineStep({
  kind: 'splitOut',
  label: 'Split Out',
  description: 'Make one item from each element of a list',
  baseName: 'splitOut',
  palette: { label: 'Split Out', create: () => ({ kind: 'splitOut', list: '' }) },
  fields: { list: { type: 'template', label: 'List', required: true } },
  children: [],
  layout: 'single',
  kindLabel: () => 'Split Out',
  title: (step) => step.name,
})
