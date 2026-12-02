import { defineConnector, contains, fileRef, SAMPLES } from './kit'

export default defineConnector({
  piece: 'open-router',
  actions: [
    'ask-lmm',
    'generate_image',
    'list_models',
  ],
  dataTransfer: ['generate_image'],
  tests: [
    { action: 'ask-lmm', input: { model: 'openai/gpt-4o-mini', prompt: 'Reply with exactly: OK', maxTokens: 5 }, check: contains('OK') },
    { action: 'generate_image', input: { model: 'google/gemini-2.5-flash-image', prompt: 'Turn this into a pencil sketch', images: [SAMPLES.image] }, check: fileRef, paid: true, timeoutMs: 120_000 },
    { action: 'list_models', input: {}, check: contains('openai/') },
  ],
})
