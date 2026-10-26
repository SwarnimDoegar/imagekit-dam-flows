import { createAction, createPiece, PieceAuth, Property } from '@activepieces/pieces-framework'

const echoAuth = PieceAuth.SecretText({
  displayName: 'API token',
  description: 'Any token. It is sent as a Bearer token to a public echo service, so the run shows it arrived (masked).',
  required: true,
})

const whoAmI = createAction({
  auth: echoAuth,
  name: 'who_am_i',
  displayName: 'Echo my credentials',
  description: 'Calls postman-echo.com with the stored token as a Bearer header and returns what the server received.',
  props: {
    note: Property.ShortText({ displayName: 'Note', description: 'Sent as a query parameter', required: false }),
  },
  async run({ auth, propsValue }) {
    const url = new URL('https://postman-echo.com/get')
    if (propsValue.note) {
      url.searchParams.set('note', propsValue.note)
    }
    const response = await fetch(url, { headers: { Authorization: `Bearer ${auth.secret_text}` } })
    const body = (await response.json()) as { headers?: Record<string, string>; args?: Record<string, string> }
    return { status: response.status, receivedAuthorization: body.headers?.authorization, receivedArgs: body.args }
  },
})

export const echoAuthPiece = createPiece({
  displayName: 'Echo (credentials test)',
  description: 'UAT-only piece that proves a stored connection is decrypted and used inside the runner',
  logoUrl: 'https://cdn.activepieces.com/pieces/http.png',
  authors: ['imagekit-uat'],
  auth: echoAuth,
  actions: [whoAmI],
  triggers: [],
})
