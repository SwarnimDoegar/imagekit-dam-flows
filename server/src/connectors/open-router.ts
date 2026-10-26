import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'open-router',
  actions: [
    'ask-lmm',
    'list_models',
  ],
  tests: [
    { action: 'ask-lmm', input: { model: 'openai/gpt-4o-mini', prompt: 'Reply with exactly: OK', maxTokens: 5 }, check: contains('OK') },
    { action: 'list_models', input: {}, check: contains('openai/') },
  ],
})
