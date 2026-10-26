import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'data-mapper',
  section: 'Text and data',
  actions: [
    'advanced_mapping',
  ],
  tests: [
    { action: 'advanced_mapping', input: { mapping: { sku: 'A1', price: 9 } }, check: contains('A1') },
  ],
})
