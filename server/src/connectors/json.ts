import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'json',
  section: 'Text and data',
  actions: [
    'convert_text_to_json',
    'convert_json_to_text',
    'run_jsonata_query',
    'merge_json',
  ],
  tests: [
    { action: 'convert_text_to_json', input: { text: '{"sku":"A1"}' }, check: contains('A1') },
    { action: 'convert_json_to_text', input: { json: { sku: 'A1' } }, check: contains('A1') },
    { action: 'run_jsonata_query', input: { json: { qty: [1, 2, 3] }, query: '$sum(qty)' }, check: contains('6') },
    { action: 'merge_json', input: { jsonArray: [{ a: 1 }, { b: 2 }], defaultStrategy: 'last' }, check: contains('"a"', '"b"') },
  ],
})
