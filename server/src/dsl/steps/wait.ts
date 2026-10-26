import { describeDuration, MAX_WAIT_MS, WAIT_UNITS, waitMilliseconds } from '../flow'
import { defineStep } from './define'

export const waitStep = defineStep({
  kind: 'wait',
  label: 'Wait',
  description: 'Pause the flow before the next step',
  baseName: 'wait',
  palette: { label: 'Wait', create: () => ({ kind: 'wait', duration: 10, unit: 'seconds' as const }) },
  fields: {
    duration: { type: 'number', label: 'Wait for', required: true, min: 0, message: 'Wait must be more than 0 and at most 30 days' },
    unit: { type: 'select', label: 'Unit', required: true, options: WAIT_UNITS },
  },
  children: [],
  layout: 'single',
  kindLabel: () => 'Wait',
  title: (step) => describeDuration(step.duration, step.unit),
  refine: (step) => (step.duration > 0 && waitMilliseconds(step) <= MAX_WAIT_MS ? undefined : 'Wait must be more than 0 and at most 30 days'),
})
