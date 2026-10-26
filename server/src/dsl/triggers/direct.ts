import { EXAMPLE_FILE } from '../flow'
import { defineTrigger } from './define'

export const manual = defineTrigger({
  type: 'manual',
  title: 'Run from the Media Library',
  description: 'Someone selects files and picks this flow under "Run automation".',
  group: 'Media Library',
  fields: {
    batch: { type: 'boolean', label: 'Selected files', falseLabel: 'Run once for each selected file', trueLabel: 'Run once with all selected files' },
    inputs: { type: 'inputFields', label: 'Ask for these details when it runs', help: 'They appear as a short form after someone picks this flow under "Run automation".', noun: 'Form' },
  },
  defaults: () => ({ type: 'manual', inputs: [], batch: false }),
  summary: (trigger) => (trigger.batch ? 'All selected files in one run' : 'One run per selected file'),
  sample: (trigger, test) => {
    const file = test.files[0] ?? EXAMPLE_FILE
    if (trigger.batch) return { files: test.files.length ? test.files : [file], inputs: test.inputs, runBy: 'you' }
    return { file, inputs: test.inputs, runBy: 'you' }
  },
  testData: 'form',
  usesFiles: true,
  pickManyFiles: (trigger) => trigger.batch,
  formInputs: (trigger) => trigger.inputs,
  runLabel: 'Run',
  runHint: 'Run with the test files and form values set on the trigger',
})

export const webhook = defineTrigger({
  type: 'webhook',
  title: 'Incoming webhook',
  description: 'Another system calls a private URL.',
  group: 'Other',
  fields: {},
  finish: (_trigger, { existing, newToken }) => ({ type: 'webhook', token: existing?.token ?? newToken() }),
  defaults: () => ({ type: 'webhook' }),
  summary: () => 'When its URL is called',
  sample: (_trigger, test) => test.payload ?? { body: {}, receivedAt: new Date().toISOString() },
  testData: 'payload',
  usesFiles: false,
  runLabel: 'Test run',
  runHint: 'Run once now with the test data shown on the trigger',
})

export const flowCalled = defineTrigger({
  type: 'flow.called',
  title: 'Called by another flow',
  description: 'Started by the "Run another flow" step.',
  group: 'Other',
  fields: {
    inputs: { type: 'inputFields', label: 'Information this flow receives', help: 'Other flows fill these in when they use the "Run another flow" step.', noun: 'Input' },
  },
  defaults: () => ({ type: 'flow.called', inputs: [] }),
  summary: (trigger) => (trigger.inputs.length ? `Takes ${trigger.inputs.length} input${trigger.inputs.length === 1 ? '' : 's'}` : 'No inputs'),
  sample: (_trigger, test) => ({ input: test.inputs, calledBy: { flowId: 'another-flow', runId: 'example' } }),
  testData: 'form',
  usesFiles: false,
  formInputs: (trigger) => trigger.inputs,
  runLabel: 'Test run',
  runHint: 'Run once now with the test data shown on the trigger',
})
