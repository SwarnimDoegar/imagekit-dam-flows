import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'akeneo',
  section: 'Product information',
  note: 'Waiting for an Akeneo sandbox (a paid edition with the Asset Manager). Customers connect their own Akeneo account; the fixtures run once a test account is in contracts/credentials.local.json under \'akeneo\'.',
  actions: [
    'upsert_asset',
    'delete_asset',
    'get_product',
    'link_assets_to_product',
  ],
  tests: [
    { action: 'get_product', input: { identifierType: 'sku', identifier: 'contract-test-sku' }, check: contains('contract-test-sku') },
  ],
})
