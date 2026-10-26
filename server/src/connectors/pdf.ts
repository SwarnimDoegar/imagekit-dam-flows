import { defineConnector, SAMPLES, contains, fileRef } from './kit'

export default defineConnector({
  piece: 'pdf',
  section: 'Images and files',
  actions: [
    'textToPdf',
    'pdfPageCount',
    'extractText',
  ],
  tests: [
    { action: 'textToPdf', input: { text: 'Hello SAMPLES.pdf' }, check: fileRef },
    { action: 'pdfPageCount', input: { file: SAMPLES.pdf }, check: contains('1') },
    { action: 'extractText', input: { file: SAMPLES.pdf }, check: contains('Dummy') },
  ],
})
