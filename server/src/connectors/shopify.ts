import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'shopify',
  note: "Waiting for a Shopify development store. Customers connect their own store with an admin token (legacy custom app) or a Dev Dashboard app's client ID and secret.",
  actions: [
    'search_products',
    'get_product_details',
    'create_product_record',
    'update_product_fields',
    'duplicate_product',
    'add_product_media',
    'list_product_media',
    'update_product_media',
    'delete_product_media',
    'reorder_product_media',
    'attach_variant_media',
    'upload_product_image',
    'list_product_variants',
    'get_product_variant_details',
    'update_product_variants',
    'set_metafields',
    'list_metafields',
  ],
  tests: [
    { action: 'search_products', input: { first: 1 }, check: contains('{') },
  ],
})
