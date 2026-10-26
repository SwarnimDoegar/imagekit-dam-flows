import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'google-gemini',
  draft: true,
  actions: [
    'generate_content',
  ],
  tests: [
    { action: 'generate_content', input: { model: 'gemini-2.5-flash', prompt: 'Reply with exactly: OK' }, check: contains('OK') },
  ],
})
