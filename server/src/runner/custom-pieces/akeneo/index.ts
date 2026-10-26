import { createAction, createPiece, PieceAuth, Property } from '@activepieces/pieces-framework'
import { fingerprint, TokenCache } from '../../../auth/token-cache'

type AkeneoAuth = { pimUrl: string; accessToken?: string; clientId?: string; clientSecret?: string; username?: string; password?: string }

const text = (value: unknown) => (value === undefined || value === null ? '' : String(value).trim())

function readAuth(auth: unknown): AkeneoAuth {
  const props = ((auth as { props?: Record<string, unknown> } | undefined)?.props ?? auth ?? {}) as Record<string, unknown>
  const pimUrl = text(props.pimUrl).replace(/\/+$/, '')
  if (!/^https:\/\//.test(pimUrl)) throw new Error('The Akeneo account needs the PIM URL, for example https://acme.cloud.akeneo.com')
  const resolved: AkeneoAuth = {
    pimUrl,
    accessToken: text(props.accessToken) || undefined,
    clientId: text(props.clientId) || undefined,
    clientSecret: text(props.clientSecret) || undefined,
    username: text(props.username) || undefined,
    password: text(props.password) || undefined,
  }
  if (!resolved.accessToken && !(resolved.clientId && resolved.clientSecret && resolved.username && resolved.password)) {
    throw new Error('Give either an App access token, or the client ID, secret, username and password of an Akeneo Connection')
  }
  return resolved
}

const tokens = new TokenCache<string>()

async function token(auth: AkeneoAuth, refresh = false): Promise<string> {
  if (auth.accessToken) return auth.accessToken
  const key = fingerprint('akeneo', auth.pimUrl, auth.clientId, auth.clientSecret, auth.username, auth.password)
  if (refresh) tokens.forget(key)
  return tokens.get(key, async () => {
    const response = await fetch(`${auth.pimUrl}/api/oauth/v1/token`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${auth.clientId}:${auth.clientSecret}`).toString('base64')}` },
      body: JSON.stringify({ grant_type: 'password', username: auth.username, password: auth.password }),
    })
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; message?: string }
    if (!response.ok || !body.access_token) throw new Error(`Akeneo sign-in failed (${response.status}): ${body.message ?? 'check the Connection details'}`)
    return { value: body.access_token, expiresInSeconds: body.expires_in ?? 3600 }
  })
}

async function akeneo<T>(auth: AkeneoAuth, method: string, path: string, body?: unknown, retried = false): Promise<{ status: number; data: T }> {
  const response = await fetch(`${auth.pimUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${await token(auth, retried)}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (response.status === 401 && !retried && !auth.accessToken) return akeneo(auth, method, path, body, true)
  const raw = await response.text()
  let data: unknown = undefined
  try {
    data = raw ? JSON.parse(raw) : undefined
  } catch {
    data = raw
  }
  if (!response.ok) {
    const detail = data as { message?: string; errors?: { property?: string; message?: string }[] } | undefined
    const errors = detail?.errors?.map((error) => `${error.property ?? ''} ${error.message ?? ''}`.trim()).join('; ')
    throw new Error(`Akeneo error ${response.status}: ${detail?.message ?? raw.slice(0, 200)}${errors ? ` (${errors})` : ''}`)
  }
  return { status: response.status, data: data as T }
}

export const akeneoAuth = PieceAuth.CustomAuth({
  displayName: 'Akeneo account',
  description:
    'Use an App access token from a custom app, or the details of an Akeneo Connection (Connect > Connection settings). Secrets are stored encrypted. The Asset Manager steps need a paid Akeneo edition.',
  required: true,
  props: {
    pimUrl: Property.ShortText({ displayName: 'PIM URL', description: 'For example https://acme.cloud.akeneo.com', required: true }),
    accessToken: PieceAuth.SecretText({ displayName: 'App access token', description: 'Leave empty to use a Connection instead', required: false }),
    clientId: Property.ShortText({ displayName: 'Connection client ID', required: false }),
    clientSecret: PieceAuth.SecretText({ displayName: 'Connection secret', required: false }),
    username: Property.ShortText({ displayName: 'Connection username', required: false }),
    password: PieceAuth.SecretText({ displayName: 'Connection password', required: false }),
  },
  validate: async ({ auth }) => {
    try {
      await akeneo(readAuth(auth), 'GET', '/api/rest/v1/system-information')
      return { valid: true }
    } catch (error) {
      return { valid: false, error: (error as Error).message }
    }
  },
})

type Props = Record<string, unknown>

function action(name: string, displayName: string, description: string, props: Record<string, unknown>, run: (auth: AkeneoAuth, props: Props) => Promise<unknown>) {
  return createAction({
    auth: akeneoAuth,
    name,
    displayName,
    description,
    props: props as never,
    async run(context) {
      return run(readAuth(context.auth), (context.propsValue ?? {}) as Props)
    },
  })
}

type Choices = { disabled: boolean; options: { label: string; value: string }[]; placeholder?: string }

async function choices(auth: unknown, load: (auth: AkeneoAuth) => Promise<{ label: string; value: string }[]>): Promise<Choices> {
  if (!auth) return { disabled: true, options: [], placeholder: 'Choose an Akeneo account first' }
  try {
    const options = await load(readAuth(auth))
    return options.length ? { disabled: false, options } : { disabled: true, options: [], placeholder: 'Nothing found in this PIM' }
  } catch (error) {
    return { disabled: true, options: [], placeholder: (error as Error).message }
  }
}

const labelOf = (item: { code: string; labels?: Record<string, string> }) => item.labels?.en_US ?? Object.values(item.labels ?? {})[0] ?? item.code

const assetFamily = () =>
  Property.Dropdown({
    auth: akeneoAuth,
    displayName: 'Asset family',
    required: true,
    refreshers: [],
    options: ({ auth }) =>
      choices(auth, async (resolved) => {
        const { data } = await akeneo<{ _embedded?: { items: { code: string; labels?: Record<string, string> }[] } }>(resolved, 'GET', '/api/rest/v1/asset-families?limit=100')
        return (data._embedded?.items ?? []).map((item) => ({ label: `${labelOf(item)} (${item.code})`, value: item.code }))
      }),
  })

const assetCode = () =>
  Property.ShortText({
    displayName: 'Asset code',
    description: 'Letters, digits and underscores; anything else becomes an underscore. A common pattern is the SKU plus the ImageKit file ID.',
    required: true,
  })

const cleanCode = (value: unknown) => {
  const code = text(value).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 255)
  if (!code) throw new Error('An asset code is required')
  return code
}

const valueOf = (data: unknown) => [{ locale: null, channel: null, data }]

const actions = [
  action(
    'upsert_asset',
    'Create or update asset in Akeneo',
    'Creates an asset in the Asset Manager that links to an ImageKit file, or updates it if the code already exists. Akeneo product link rules can then attach it to products.',
    {
      family: assetFamily(),
      code: assetCode(),
      linkAttribute: Property.Dropdown({
        auth: akeneoAuth,
        displayName: 'Media link attribute',
        description: 'The family attribute that stores the link.',
        required: true,
        refreshers: ['family'],
        options: ({ auth, family }) =>
          choices(auth, async (resolved) => {
            if (!family) return []
            const { data } = await akeneo<{ code: string; type: string; labels?: Record<string, string> }[]>(resolved, 'GET', `/api/rest/v1/asset-families/${encodeURIComponent(String(family))}/attributes`)
            return data.filter((attribute) => attribute.type === 'media_link').map((attribute) => ({ label: `${labelOf(attribute)} (${attribute.code})`, value: attribute.code }))
          }),
      }),
      mediaLink: Property.ShortText({
        displayName: 'Media link',
        description: 'The ImageKit URL, or the part after the attribute prefix if the family has one.',
        required: true,
      }),
      otherValues: Property.Object({
        displayName: 'Other attribute values',
        description: 'Attribute code and value, for example sku and SHOE-RED-42 so a product link rule can match it.',
        required: false,
      }),
    },
    async (auth, props) => {
      const family = text(props.family)
      const code = cleanCode(props.code)
      const values: Record<string, unknown> = { [text(props.linkAttribute)]: valueOf(text(props.mediaLink)) }
      for (const [attribute, value] of Object.entries((props.otherValues ?? {}) as Props)) {
        if (attribute) values[attribute] = valueOf(value)
      }
      const { status } = await akeneo(auth, 'PATCH', `/api/rest/v1/asset-families/${encodeURIComponent(family)}/assets/${encodeURIComponent(code)}`, { code, values })
      return { family, code, created: status === 201, updated: status === 204, url: `${auth.pimUrl}/#/asset/${encodeURIComponent(family)}/${encodeURIComponent(code)}` }
    },
  ),
  action(
    'delete_asset',
    'Delete asset in Akeneo',
    'Deletes an asset from the Asset Manager. Akeneo removes it from every product.',
    { family: assetFamily(), code: assetCode() },
    async (auth, props) => {
      const family = text(props.family)
      const code = cleanCode(props.code)
      await akeneo(auth, 'DELETE', `/api/rest/v1/asset-families/${encodeURIComponent(family)}/assets/${encodeURIComponent(code)}`)
      return { deleted: true, family, code }
    },
  ),
  action(
    'get_product',
    'Get product information from Akeneo',
    'Reads a product by SKU or UUID, optionally with completeness and quality scores.',
    {
      identifierType: Property.StaticDropdown({
        displayName: 'Find the product by',
        required: true,
        options: { options: [{ label: 'SKU (identifier)', value: 'sku' }, { label: 'UUID', value: 'uuid' }] },
      }),
      identifier: Property.ShortText({ displayName: 'SKU or UUID', required: true }),
      withCompleteness: Property.Checkbox({ displayName: 'Include completeness', required: false }),
      withQualityScores: Property.Checkbox({ displayName: 'Include quality scores', required: false }),
    },
    async (auth, props) => {
      const query = new URLSearchParams()
      if (props.withCompleteness) query.set('with_completenesses', 'true')
      if (props.withQualityScores) query.set('with_quality_scores', 'true')
      const base = text(props.identifierType) === 'uuid' ? '/api/rest/v1/products-uuid/' : '/api/rest/v1/products/'
      const { data } = await akeneo(auth, 'GET', `${base}${encodeURIComponent(text(props.identifier))}${query.size ? `?${query}` : ''}`)
      return data
    },
  ),
  action(
    'link_assets_to_product',
    'Link assets to a product in Akeneo',
    'Adds assets to a product\'s asset collection directly, for PIMs without a product link rule. Cloudinary has no equivalent.',
    {
      sku: Property.ShortText({ displayName: 'Product SKU', required: true }),
      attribute: Property.Dropdown({
        auth: akeneoAuth,
        displayName: 'Asset collection attribute',
        required: true,
        refreshers: [],
        options: ({ auth }) =>
          choices(auth, async (resolved) => {
            const search = encodeURIComponent(JSON.stringify({ type: [{ operator: 'IN', value: ['pim_catalog_asset_collection'] }] }))
            const { data } = await akeneo<{ _embedded?: { items: { code: string; labels?: Record<string, string> }[] } }>(resolved, 'GET', `/api/rest/v1/attributes?limit=100&search=${search}`)
            return (data._embedded?.items ?? []).map((item) => ({ label: `${labelOf(item)} (${item.code})`, value: item.code }))
          }),
      }),
      assetCodes: Property.Array({ displayName: 'Asset codes', required: true }),
      mode: Property.StaticDropdown({
        displayName: 'How',
        required: true,
        options: { options: [{ label: 'Add to the existing assets', value: 'add' }, { label: 'Replace all assets', value: 'replace' }] },
      }),
    },
    async (auth, props) => {
      const sku = text(props.sku)
      const attribute = text(props.attribute)
      const codes = (Array.isArray(props.assetCodes) ? props.assetCodes : []).map(cleanCode)
      let next = codes
      if (text(props.mode) !== 'replace') {
        const { data } = await akeneo<{ values?: Record<string, { locale: unknown; channel: unknown; data: string[] }[]> }>(auth, 'GET', `/api/rest/v1/products/${encodeURIComponent(sku)}`)
        const current = data.values?.[attribute]?.find((value) => value.locale === null && value.channel === null)?.data ?? []
        next = Array.from(new Set([...current, ...codes]))
      }
      if (next.length > 50) throw new Error('Akeneo allows at most 50 assets in one asset collection')
      await akeneo(auth, 'PATCH', `/api/rest/v1/products/${encodeURIComponent(sku)}`, { values: { [attribute]: valueOf(next) } })
      return { sku, attribute, assets: next }
    },
  ),
]

export const akeneoPiece = createPiece({
  displayName: 'Akeneo',
  description: 'Send ImageKit files to the Akeneo Asset Manager and read product information.',
  logoUrl: '/dam-flows/app/icons/akeneo.png',
  authors: ['imagekit'],
  auth: akeneoAuth,
  actions: actions as never,
  triggers: [],
})
