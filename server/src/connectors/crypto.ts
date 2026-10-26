import { createHash, createHmac } from 'node:crypto'
import { defineConnector, contains, lengthIs } from './kit'

export default defineConnector({
  piece: 'crypto',
  section: 'Text and data',
  actions: [
    'hash-text',
    'hmac-signature',
    'base64-encode',
    'base64-decode',
    'generate-password',
  ],
  tests: [
    { action: 'hash-text', input: { method: 'sha256', text: 'imagekit' }, check: contains(createHash('sha256').update('imagekit').digest('hex')) },
    { action: 'hmac-signature', input: { secretKey: 'key', secretKeyEncoding: 'utf-8', text: 'imagekit', method: 'sha256' }, check: contains(createHmac('sha256', 'key').update('imagekit').digest('hex')) },
    { action: 'base64-encode', input: { text: 'imagekit' }, check: contains('aW1hZ2VraXQ=') },
    { action: 'base64-decode', input: { text: 'aW1hZ2VraXQ=' }, check: contains('imagekit') },
    { action: 'generate-password', input: { length: 20, characterSet: 'alphanumeric' }, check: lengthIs(20) },
  ],
})
