import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'xml',
  section: 'Text and data',
  actions: [
    'convert-json-to-xml',
    'convert-xml-to-json',
    'create-xml',
  ],
  tests: [
    { action: 'convert-json-to-xml', input: { json: { product: { sku: 'A1' } } }, check: contains('<sku>A1</sku>') },
    { action: 'convert-xml-to-json', input: { xml: '<product><sku>A1</sku></product>' }, check: contains('A1') },
    { action: 'create-xml', input: { json: { sku: 'A1' }, rootElement: 'product' }, check: contains('<product>', 'A1') },
  ],
})
