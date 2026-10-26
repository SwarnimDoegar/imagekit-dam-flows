import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'openai',
  draft: true,
  actions: [
    'ask_chatgpt',
  ],
  tests: [
    { action: 'ask_chatgpt', input: { model: 'gpt-4o-mini', prompt: 'Reply with exactly: OK', maxTokens: 5 }, check: contains('OK') },
  ],
})
