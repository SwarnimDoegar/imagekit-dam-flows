import { contains, defineConnector, equals, fileRef, SAMPLES, text } from './kit'

export default defineConnector({
  piece: 'csv',
  section: 'Text and data',
  actions: [
    'convert_csv_to_json',
    'convert_json_to_csv',
    'filter_csv_rows',
    'sort_csv_rows',
    'select_csv_columns',
    'remove_duplicate_csv_rows',
    'merge_csv',
    'split_csv',
    'create_csv_file',
    'convert_csv_to_excel',
  ],
  tests: [
    { action: 'convert_csv_to_json', input: { csv_text: SAMPLES.csv, has_headers: true, delimiter_type: ',' }, check: contains('Ann', 'Bob') },
    { action: 'convert_json_to_csv', input: { json_array: [{ name: 'Ann', age: 30 }], delimiter_type: ',' }, check: contains('Ann') },
    { action: 'filter_csv_rows', input: { csv_text: SAMPLES.csv, column: 'name', condition: 'equals', value: 'Bob' }, check: (output) => (text(output).includes('Bob') && !text(output).includes('Ann') ? null : `unexpected rows: ${text(output).slice(0, 200)}`) },
    { action: 'sort_csv_rows', input: { csv_text: SAMPLES.csv, column: 'age', direction: 'desc', compare_as: 'number' }, check: contains('Bob') },
    { action: 'select_csv_columns', input: { csv_text: SAMPLES.csv, columns: ['name'] }, check: (output) => (text(output).includes('Ann') && !text(output).includes('30') ? null : `columns not selected: ${text(output).slice(0, 200)}`) },
    { action: 'remove_duplicate_csv_rows', input: { csv_text: SAMPLES.csv }, check: contains('Bob') },
    { action: 'merge_csv', input: { csv_texts: ['sku\nA1', 'sku\nB2'] }, check: contains('A1', 'B2') },
    { action: 'split_csv', input: { csv_text: SAMPLES.csv, rows_per_chunk: 2 }, check: contains('Ann', 'Bob') },
    { action: 'create_csv_file', input: { json_array: [{ sku: 'A1' }] }, check: fileRef },
    { action: 'convert_csv_to_excel', input: { csv_text: 'sku,qty\nA1,2' }, check: fileRef },
  ],
})
