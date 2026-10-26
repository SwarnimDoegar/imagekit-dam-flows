import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'http',
  section: 'Web requests',
  builder: false,
  actions: [
    'send_request',
    'parse_url',
  ],
  tests: [
    { action: 'send_request', input: { method: 'GET', url: 'https://postman-echo.com/get', queryParams: { sku: 'A1' } }, check: contains('"sku":"A1"') },
    { action: 'parse_url', input: { url: 'https://ik.imagekit.io/demo/a.jpg?tr=w-100' }, check: contains('ik.imagekit.io') },
  ],
})
