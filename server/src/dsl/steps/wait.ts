import { describeDuration, WAIT_UNITS, waitMilliseconds } from '../flow'
import { defineStep } from './define'

export const waitStep = defineStep({
  kind: 'wait',
  label: 'Wait',
  description: 'Pause the flow before the next step',
  baseName: 'wait',
  palette: { label: 'Wait', create: () => ({ kind: 'wait', mode: 'duration' as const, duration: 10, unit: 'seconds' as const }) },
  fields: {
    mode: { type: 'select', label: 'Wait mode', default: 'duration', options: [{ value: 'duration', label: 'For a duration' }, { value: 'until', label: 'Until a UTC time' }] },
    duration: { type: 'number', label: 'Wait for', min: 0, visibleWhen: (parent) => parent.mode !== 'until' },
    unit: { type: 'select', label: 'Unit', default: 'seconds', options: WAIT_UNITS, visibleWhen: (parent) => parent.mode !== 'until' },
    until: { type: 'template', label: 'UTC time', visibleWhen: (parent) => parent.mode === 'until' },
  },
  children: [],
  layout: 'single',
  kindLabel: () => 'Wait',
  title: (step) => step.mode === 'until' ? `Until ${step.until ?? 'UTC time'}` : describeDuration(step.duration ?? 0, step.unit ?? 'seconds'),
  refine: (step) => step.mode === 'until'
    ? (step.until && (step.until.includes('{{') || /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(step.until) && Number.isFinite(Date.parse(step.until))) ? undefined : 'Enter an ISO UTC timestamp or template')
    : (step.duration !== undefined && step.duration > 0 && Number.isFinite(waitMilliseconds(step)) && waitMilliseconds(step) > 0 ? undefined : 'Wait must be more than 0'),
})
