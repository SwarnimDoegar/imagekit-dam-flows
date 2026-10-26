import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'echo-auth',
  builder: false,
  actions: [
    'who_am_i',
  ],
  tests: [
    { action: 'who_am_i', input: { note: 'contract' }, auth: { fields: { secret_text: 'contract-token-123' } }, check: contains('Bearer ••••') },
  ],
})
