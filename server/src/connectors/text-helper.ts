import { defineConnector, contains, equals } from './kit'

export default defineConnector({
  piece: 'text-helper',
  section: 'Text and data',
  actions: [
    'concat',
    'replace',
    'split',
    'find',
    'find_all',
    'slugify',
    'stripHtml',
    'markdown_to_html',
    'html_to_markdown',
    'defaultValue',
    'json_to_ascii_table',
    'extract_from_html',
  ],
  tests: [
    { action: 'concat', input: { texts: ['a', 'b'], separator: '-' }, check: equals('a-b') },
    { action: 'replace', input: { text: 'hello world', searchValue: 'world', replaceValue: 'there' }, check: contains('hello there') },
    { action: 'split', input: { text: 'a,b,c', delimiter: ',' }, check: equals(['a', 'b', 'c']) },
    { action: 'find', input: { text: 'SKU-123 and SKU-456', expression: 'SKU-\\d+' }, check: contains('SKU-123') },
    { action: 'find_all', input: { text: 'SKU-123 and SKU-456', expression: 'SKU-\\d+' }, check: contains('SKU-123', 'SKU-456') },
    { action: 'slugify', input: { text: 'Red Running Shoe' }, check: equals('Red-Running-Shoe') },
    { action: 'stripHtml', input: { html: '<p>Hi <b>there</b></p>' }, check: contains('Hi there') },
    { action: 'markdown_to_html', input: { markdown: '# Title', flavor: 'github', headerLevelStart: 1, tables: true, noHeaderId: false, simpleLineBreaks: false, openLinksInNewWindow: false }, check: contains('<h1', 'Title') },
    { action: 'html_to_markdown', input: { html: '<h1>Title</h1>' }, check: contains('Title') },
    { action: 'defaultValue', input: { value: '', defaultString: 'fallback' }, check: equals('fallback') },
    { action: 'json_to_ascii_table', input: { data: [{ sku: 'A1', qty: 2 }] }, check: contains('sku', 'A1') },
    { action: 'extract_from_html', input: { html: '<html><head><title>Shop</title></head></html>', target: 'title', extractionType: 'textContent', returnMultiple: false }, check: contains('Shop') },
  ],
})
