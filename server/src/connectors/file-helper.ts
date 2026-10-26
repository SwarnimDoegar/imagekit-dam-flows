import { defineConnector, SAMPLES, contains, fileRef } from './kit'

export default defineConnector({
  piece: 'file-helper',
  section: 'Images and files',
  actions: [
    'createFile',
    'read_file',
    'get_file_name',
  ],
  tests: [
    { action: 'createFile', input: { content: 'hello', fileName: 'hello.txt', encoding: 'utf8' }, check: fileRef },
    { action: 'read_file', input: { file: SAMPLES.textFile, readOptions: 'text' }, check: contains('hello contract') },
    { action: 'get_file_name', input: { file: SAMPLES.textFile }, check: contains('file') },
  ],
})
