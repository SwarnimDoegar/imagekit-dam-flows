import { defineConnector, SAMPLES, contains, fileRef } from './kit'

export default defineConnector({
  piece: 'image-helper',
  section: 'Images and files',
  actions: [
    'get_meta_data',
    'resize_image',
    'crop_image',
    'rotate_image',
    'compress_image',
    'convert_image_format',
    'image_to_base64',
  ],
  tests: [
    { action: 'get_meta_data', input: { image: SAMPLES.image }, check: contains('Image Width') },
    { action: 'resize_image', input: { image: SAMPLES.image, width: 200, height: 200, aspectRatio: true }, check: fileRef },
    { action: 'crop_image', input: { image: SAMPLES.image, left: 0, top: 0, width: 100, height: 100 }, check: fileRef },
    { action: 'rotate_image', input: { image: SAMPLES.image, degree: 90 }, check: fileRef },
    { action: 'compress_image', input: { image: SAMPLES.image, quality: 60, format: 'jpg' }, check: fileRef },
    { action: 'convert_image_format', input: { image: SAMPLES.image, outputFormat: 'PNG' }, check: fileRef },
    { action: 'image_to_base64', input: { image: SAMPLES.image }, check: contains('/9j/') },
  ],
})
