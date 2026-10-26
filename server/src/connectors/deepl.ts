import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'deepl',
  draft: true,
  actions: [
    'translate_text',
  ],
  tests: [
    { action: 'translate_text', input: { text: 'Hello', target_lang: 'DE' }, check: contains('Hallo') },
  ],
})
