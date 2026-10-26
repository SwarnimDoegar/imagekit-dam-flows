import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'claude',
  draft: true,
  actions: [
    'ask_claude',
  ],
  tests: [
    { action: 'ask_claude', input: { model: 'claude-haiku-5-5', prompt: 'Reply with exactly: OK', maxTokens: 5 }, check: contains('OK') },
  ],
})
