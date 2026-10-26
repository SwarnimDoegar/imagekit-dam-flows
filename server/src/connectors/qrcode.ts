import { defineConnector, fileRef } from './kit'

export default defineConnector({
  piece: 'qrcode',
  section: 'Images and files',
  actions: [
    'text_to_qrcode',
  ],
  tests: [
    { action: 'text_to_qrcode', input: { text: 'https://imagekit.io' }, check: fileRef },
  ],
})
