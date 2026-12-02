import { EXAMPLE_FILE } from '../flow'
import { defineTrigger } from './define'

export const manual = defineTrigger({
  type: 'manual',
  title: 'Manual run',
  description: 'Someone selects files in the Media Library and picks this flow under "Run flow", or presses Run on the flow page.',
  group: 'Media Library',
  fields: {
    needsFiles: { type: 'boolean', label: 'Selected files', default: true, trueLabel: 'Needs selected files (Media Library only)', falseLabel: 'Can also run without files from the flow page' },
    inputs: { type: 'inputFields', label: 'Ask for these details when it runs', help: 'They appear as a short form when someone runs this flow.', noun: 'Form' },
  },
  defaults: () => ({ type: 'manual', inputs: [], needsFiles: true }),
  summary: (trigger) => (trigger.needsFiles ? 'Run on selected files' : 'Run with or without files'),
  sample: (_trigger, test) => ({ file: test.files[0] ?? EXAMPLE_FILE, inputs: test.inputs }),
  testData: 'form',
  usesFiles: true,
  pickManyFiles: () => true,
  formInputs: (trigger) => trigger.inputs,
  runLabel: 'Run',
  runHint: 'Run with the test files and form values set on the trigger',
})

export const webhook = defineTrigger({
  type: 'webhook',
  title: 'Incoming webhook',
  description: 'Another system calls a private URL.',
  group: 'Other',
  fields: { signing: { type: 'object', label: 'Signature', fields: { enabled: { type: 'boolean', label: 'Require HMAC signature' } } } },
  finish: (trigger, { existing, newToken }) => ({ type: 'webhook', token: existing?.token ?? newToken(), signing: trigger.signing, secret: trigger.signing?.enabled ? existing?.secret ?? newToken() : existing?.secret }),
  defaults: () => ({ type: 'webhook' }),
  summary: () => 'When its URL is called',
  sample: (_trigger, test) => test.payload ?? { body: {}, receivedAt: new Date().toISOString(), deliveryId: 'example' },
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
  sample: (_trigger, test) => ({ ...test.inputs }),
  testData: 'form',
  usesFiles: false,
  formInputs: (trigger) => trigger.inputs,
  runLabel: 'Test run',
  runHint: 'Run once now with the test data shown on the trigger',
})
