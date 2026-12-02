import { defineStep } from './define'

export const switchStep = defineStep({
  kind: 'switch',
  label: 'Switch',
  description: 'Send each item down the first matching rule',
  baseName: 'switch',
  palette: { label: 'Switch', create: () => ({ kind: 'switch', rules: [{ name: 'rule1', condition: { left: '', operator: 'equals' as const, right: '' }, steps: [] }], fallback: [] }) },
  fields: {},
  children: [],
  childrenFor: (step) => [...step.rules.map((rule, index) => ({ key: `rule${index}`, label: rule.name, path: ['rules', index, 'steps'] })), { key: 'fallback', label: 'fallback' }],
  layout: 'fork',
  kindLabel: () => 'Switch',
  title: (step) => step.name,
})
