import { defineConnector, SAMPLES, fileRef } from './kit'

export default defineConnector({
  piece: 'photoroom',
  draft: true,
  actions: [
    'removeBackground',
  ],
  tests: [
    { action: 'removeBackground', input: { file: SAMPLES.image, filename: 'cutout.png' }, check: fileRef },
  ],
})
