import { contains, defineConnector } from './kit'

export default defineConnector({
  piece: 'echo-auth',
  builder: false,
  actions: ['who_am_i', 'delay', 'rate_limited', 'flaky', 'flaky_safe', 'generate', 'measure', 'call_endpoint', 'generate_image_sim'],
  dataTransfer: ['generate_image_sim'],
  idempotent: ['who_am_i', 'delay', 'rate_limited', 'flaky_safe', 'generate', 'measure', 'call_endpoint'],
  tests: [{ action: 'who_am_i', input: { note: 'contract' }, auth: { fields: { secret_text: 'contract-token-123' } }, check: contains('Bearer ••••') }],
})
