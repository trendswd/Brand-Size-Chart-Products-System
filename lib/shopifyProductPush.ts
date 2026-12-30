import { parseCollectionHandles, type ProductDetail } from '@/lib/productDetails'
import type { ProductVariantRow } from '@/lib/productVariants'
import type { PosStockItem } from '@/lib/posStock'
import { getShopifyAccessToken, normalizeShopifySku } from '@/lib/shopify'
import { getResolvedShopifyStoreDomainSync } from '@/lib/shopifyStores'
import { getShopifyStoreContextDomain } from '@/lib/shopifyStoreContext'
import { resolveShopifyStoreDomain } from '@/lib/shopifyStoresServer'
import {
  formatShopifyExportPrice,
  productHasShopifySizeOption,
  productToShopifyHandle,
  SHOPIFY_PRODUCT_CATEGORY_GID,
  SHOPIFY_PRODUCT_CREATE_STATUS,
  SHOPIFY_PRODUCT_VENDOR,
} from '@/lib/productShopifyExport'
import {
  attachSizeChartImageMetafield,
  type ShopifySizeChartImageInput,
} from '@/lib/shopifySizeChartMetafield'

const SHOPIFY_API_VERSION = '2024-10'

const PRODUCT_BY_HANDLE_QUERY = `
  query ProductByHandle($handle: String!) {
    productByHandle(handle: $handle) {
      id
      handle
      title
    }
  }
`

const SHOPIFY_VARIANTS_STATUS_QUERY =
  '(product_status:active OR product_status:draft OR product_status:archived)'

const SHOPIFY_SKU_PRODUCT_REFERENCES_QUERY = `
  query ProductVariantReferences($cursor: String, $query: String) {
    productVariants(first: 250, after: $cursor, query: $query) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          sku
          product {
            id
            title
            handle
          }
        }
      }
    }
  }
`

const SHOPIFY_PRODUCT_VARIANTS_QUERY = `
  query ProductVariantOptions($id: ID!, $cursor: String) {
    product(id: $id) {
      id
      title
      handle
      options {
        name
        values
      }
      variants(first: 250, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          node {
            sku
            selectedOptions {
              name
              value
            }
          }
        }
      }
    }
  }
`

const PRODUCT_VARIANTS_BULK_CREATE_MUTATION = `
  mutation ProductVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: DEFAULT) {
      productVariants {
        id
        sku
      }
      userErrors {
        field
        message
      }
    }
  }
`

const PRIMARY_LOCATION_QUERY = `
  query ShopifyPrimaryLocation {
    locations(first: 1) {
      edges {
        node {
          id
        }
      }
    }
  }
`

const PRODUCT_SET_MUTATION = `
  mutation ProductSet($input: ProductSetInput!) {
    productSet(input: $input) {
      product {
        id
        handle
        title
      }
      userErrors {
        field
        message
      }
    }
  }
`

const COLLECTION_BY_HANDLE_QUERY = `
  query CollectionByHandle($handle: String!) {
    collectionByHandle(handle: $handle) {
      id
      handle
      title
    }
  }
`

const PRODUCT_UPDATE_MUTATION = `
  mutation ProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`

const PUBLICATIONS_QUERY = `
  query ShopifyPublications($cursor: String) {
    publications(first: 50, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          name
        }
      }
    }
  }
`

const PUBLISHABLE_PUBLISH_MUTATION = `
  mutation PublishablePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable {
        ... on Product {
          id
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`

type ProductByHandleResponse = {
  productByHandle?: { id?: string | null; handle?: string | null; title?: string | null } | null
}

type ShopifyProductVariantReference = {
  productId: string
  handle: string
  title: string
}

type ShopifyVariantUpdateOption = {
  name?: string | null
  values?: string[] | null
}

type ShopifyVariantUpdateSelectedOption = {
  name?: string | null
  value?: string | null
}

type ShopifyProductVariantReferencesResponse = {
  productVariants?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
    edges?: Array<{
      node?: {
        sku?: string | null
        product?: { id?: string | null; title?: string | null; handle?: string | null } | null
      } | null
    }>
  }
}

type ShopifyProductVariantOptionsResponse = {
  product?: {
    id?: string | null
    title?: string | null
    handle?: string | null
    options?: ShopifyVariantUpdateOption[] | null
    variants?: {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
      edges?: Array<{
        node?: { sku?: string | null; selectedOptions?: ShopifyVariantUpdateSelectedOption[] | null } | null
      }>
    } | null
  } | null
}

type ShopifyProductVariantsBulkCreateResponse = {
  productVariantsBulkCreate?: {
    productVariants?: Array<{ id?: string | null; sku?: string | null } | null> | null
    userErrors?: Array<{ field?: string[] | null; message?: string | null }>
  }
}

type PrimaryLocationResponse = {
  locations?: {
    edges?: Array<{ node?: { id?: string | null } | null }>
  }
}

type ProductSetResponse = {
  productSet?: {
    product?: { id?: string | null; handle?: string | null; title?: string | null }
    userErrors?: Array<{ field?: string[] | null; message?: string | null }>
  }
}

export type ShopifyProductCreateResult = {
  productId: string
  handle: string
  title: string
  adminUrl: string
  sizeChartMetafield?: 'set' | 'skipped' | 'failed'
  sizeChartImageUrl?: string | null
  sizeChartWarning?: string
  collectionsJoined?: string[]
  collectionsMissing?: string[]
  collectionsWarning?: string
  /** Sales-channel publication names the product was enabled on (product stays DRAFT). */
  publicationsEnabled?: string[]
  publicationsWarning?: string
  productStatus?: string
  sizeChartStatus?: string | null
  storeName?: string
  storeDomain?: string
}

export type ShopifyVariantUpdateCandidate = {
  productId: string
  handle: string
  title: string
  adminUrl: string
  matchedSkuCount: number
}

export type ShopifyVariantUpdatePreview = {
  candidates: ShopifyVariantUpdateCandidate[]
  selectionRequired: boolean
  targetProduct: ShopifyVariantUpdateCandidate | null
  variantsToAdd: Array<Pick<ProductVariantRow, 'color' | 'size' | 'sku' | 'barcode' | 'quantity'>>
  skippedNoSkuCount: number
}

export type ShopifyVariantUpdateResult = {
  productId: string
  handle: string
  title: string
  adminUrl: string
  addedVariantCount: number
}

export type ShopifyVariantUpdateSource = Pick<
  ProductDetail,
  'title' | 'item_code' | 'sale_price' | 'retail_price' | 'variant_grams'
>

type CollectionByHandleResponse = {
  collectionByHandle?: { id?: string | null; handle?: string | null; title?: string | null } | null
}

type ProductUpdateResponse = {
  productUpdate?: {
    product?: { id?: string | null } | null
    userErrors?: Array<{ field?: string[] | null; message?: string | null }>
  }
}

type PublicationsResponse = {
  publications?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
    edges?: Array<{
      node?: { id?: string | null; name?: string | null } | null
    } | null>
  }
}

type PublishablePublishResponse = {
  publishablePublish?: {
    publishable?: { id?: string | null } | null
    userErrors?: Array<{ field?: string[] | null; message?: string | null }>
  }
}

const cachedPrimaryLocationIdByStore = new Map<string, string>()

async function runShopifyGraphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const store = await resolveShopifyStoreDomain()
  const token = await getShopifyAccessToken()
  const res = await fetch(`https://${store}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  })

  const payload = (await res.json().catch(() => ({}))) as {
    data?: T
    errors?: Array<{ message?: string }>
  }

  if (!res.ok) {
    throw new Error(`Shopify API error (${res.status}).`)
  }

  if (payload.errors?.length) {
    throw new Error(payload.errors.map((entry) => entry.message).filter(Boolean).join(' ') || 'Shopify GraphQL error.')
  }

  if (!payload.data) {
    throw new Error('Shopify GraphQL returned no data.')
  }

  return payload.data
}

function shopifyProductAdminUrl(productId: string): string {
  const store = getShopifyStoreContextDomain() || getResolvedShopifyStoreDomainSync()
  const numeric = productId.split('/').pop()
  return `https://${store}/admin/products/${numeric}`
}

function uniqueOptionValues(rows: ProductVariantRow[], field: 'color' | 'size'): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const row of rows) {
    const value = field === 'color' ? row.color.trim() : row.size.trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function resolveVariantPrices(
  product: Pick<ProductDetail, 'sale_price' | 'retail_price'>,
  variant: ProductVariantRow
): { sale: string; retail: string } {
  const sale =
    variant.sale_price.trim() !== ''
      ? variant.sale_price.trim()
      : product.sale_price !== null
        ? formatShopifyExportPrice(product.sale_price)
        : ''
  const retail =
    variant.retail_price.trim() !== ''
      ? variant.retail_price.trim()
      : product.retail_price !== null
        ? formatShopifyExportPrice(product.retail_price)
        : ''
  return { sale, retail }
}

function parseVariantQuantity(raw: string): number {
  const value = Number(String(raw ?? '').trim())
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

function buildInventoryItemInput(variantGrams: number | null): Record<string, unknown> {
  const input: Record<string, unknown> = { tracked: true }
  if (variantGrams !== null && Number.isFinite(variantGrams) && variantGrams >= 0) {
    input.measurement = {
      weight: {
        value: variantGrams,
        unit: 'GRAMS',
      },
    }
  }
  return input
}

function buildVariantSetInput(
  product: ProductDetail,
  variant: ProductVariantRow,
  hasSizeOption: boolean,
  locationId: string
): Record<string, unknown> {
  const { sale, retail } = resolveVariantPrices(product, variant)
  const price = formatShopifyExportPrice(sale) || '0.00'
  const compareAtPrice = formatShopifyExportPrice(retail)
  const optionValues: Array<{ optionName: string; name: string }> = [{ optionName: 'Color', name: variant.color.trim() }]
  if (hasSizeOption && variant.size.trim()) {
    optionValues.push({ optionName: 'Size', name: variant.size.trim() })
  }

  const input: Record<string, unknown> = {
    optionValues,
    sku: variant.sku.trim(),
    price,
    inventoryPolicy: 'DENY',
    taxable: false,
    inventoryItem: buildInventoryItemInput(product.variant_grams),
    inventoryQuantities: [
      {
        locationId,
        name: 'available',
        quantity: parseVariantQuantity(variant.quantity),
      },
    ],
  }

  const barcode = String(variant.barcode ?? '').trim()
  if (barcode) input.barcode = barcode
  if (compareAtPrice) input.compareAtPrice = compareAtPrice

  return input
}

function buildDefaultVariantSetInput(product: ProductDetail, locationId: string): Record<string, unknown> {
  const price = formatShopifyExportPrice(product.sale_price) || '0.00'
  const compareAtPrice = formatShopifyExportPrice(product.retail_price)
  const input: Record<string, unknown> = {
    sku: product.item_code.trim(),
    price,
    inventoryPolicy: 'DENY',
    taxable: false,
    inventoryItem: buildInventoryItemInput(product.variant_grams),
    inventoryQuantities: [
      {
        locationId,
        name: 'available',
        quantity: 0,
      },
    ],
  }
  if (compareAtPrice) input.compareAtPrice = compareAtPrice
  return input
}

export function buildShopifyProductSetInput(product: ProductDetail, locationId: string): Record<string, unknown> {
  const handle = productToShopifyHandle(product.title, product.item_code)
  const tags = [product.category, product.stuff].map((value) => value.trim()).filter(Boolean)
  const variantRows = product.variants_data.rows
  const hasSizeOption = productHasShopifySizeOption(variantRows, product.variants_data.sizes)

  const input: Record<string, unknown> = {
    title: product.title.trim(),
    descriptionHtml: product.body_html || '',
    vendor: SHOPIFY_PRODUCT_VENDOR,
    productType: product.product_type.trim(),
    tags,
    status: SHOPIFY_PRODUCT_CREATE_STATUS,
    category: SHOPIFY_PRODUCT_CATEGORY_GID,
    handle,
  }

  if (variantRows.length === 0) {
    input.variants = [buildDefaultVariantSetInput(product, locationId)]
    return input
  }

  const colors = uniqueOptionValues(variantRows, 'color')
  const productOptions: Array<{ name: string; values: Array<{ name: string }> }> = [
    { name: 'Color', values: colors.map((name) => ({ name })) },
  ]
  if (hasSizeOption) {
    const sizes = uniqueOptionValues(variantRows, 'size')
    if (sizes.length > 0) {
      productOptions.push({ name: 'Size', values: sizes.map((name) => ({ name })) })
    }
  }

  input.productOptions = productOptions
  input.variants = variantRows.map((variant) => buildVariantSetInput(product, variant, hasSizeOption, locationId))
  return input
}

function normalizeShopifyLocationId(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  if (value.startsWith('gid://shopify/Location/')) return value
  if (/^\d+$/.test(value)) return `gid://shopify/Location/${value}`
  return value
}

function resolveConfiguredShopifyLocationId(): string | null {
  const fromEnv = normalizeShopifyLocationId(process.env.SHOPIFY_LOCATION_ID ?? '')
  return fromEnv || null
}

async function fetchPrimaryShopifyLocationId(): Promise<string> {
  const store = await resolveShopifyStoreDomain()
  const cached = cachedPrimaryLocationIdByStore.get(store)
  if (cached) return cached

  const configured = resolveConfiguredShopifyLocationId()
  if (configured && !getShopifyStoreContextDomain()) {
    cachedPrimaryLocationIdByStore.set(store, configured)
    return configured
  }

  try {
    const data: PrimaryLocationResponse = await runShopifyGraphql<PrimaryLocationResponse>(PRIMARY_LOCATION_QUERY)
    const locationId = data.locations?.edges?.[0]?.node?.id
    if (!locationId) throw new Error('No Shopify location found for inventory.')
    cachedPrimaryLocationIdByStore.set(store, locationId)
    return locationId
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/access denied for locations field/i.test(message) || /ACCESS_DENIED/i.test(message)) {
      throw new Error(
        'Shopify denied access to locations. Enable the read_locations scope on your Shopify app (and write_inventory if needed), then reinstall/reauthorize the app — or set SHOPIFY_LOCATION_ID in .env.local to your location GID/numeric id (Settings → Locations in Shopify Admin).'
      )
    }
    throw err
  }
}

async function assertShopifyHandleAvailable(handle: string): Promise<void> {
  const data: ProductByHandleResponse = await runShopifyGraphql<ProductByHandleResponse>(PRODUCT_BY_HANDLE_QUERY, {
    handle,
  })
  if (data.productByHandle?.id) {
    throw new Error(`A Shopify product with handle "${handle}" already exists.`)
  }
}

async function resolveCollectionIdsByHandles(handles: string[]): Promise<{
  ids: string[]
  joined: string[]
  missing: string[]
}> {
  const ids: string[] = []
  const joined: string[] = []
  const missing: string[] = []

  for (const handle of handles) {
    try {
      const data = await runShopifyGraphql<CollectionByHandleResponse>(COLLECTION_BY_HANDLE_QUERY, { handle })
      const collectionId = data.collectionByHandle?.id
      if (!collectionId) {
        missing.push(handle)
        continue
      }
      ids.push(collectionId)
      joined.push(handle)
    } catch {
      missing.push(handle)
    }
  }

  return { ids, joined, missing }
}

async function joinProductCollections(productId: string, collectionIds: string[]): Promise<void> {
  if (collectionIds.length === 0) return

  const data = await runShopifyGraphql<ProductUpdateResponse>(PRODUCT_UPDATE_MUTATION, {
    product: {
      id: productId,
      collectionsToJoin: collectionIds,
    },
  })

  const userErrors = data.productUpdate?.userErrors ?? []
  if (userErrors.length > 0) {
    throw new Error(
      userErrors.map((entry) => entry.message).filter(Boolean).join(' ') ||
        'Failed to add product to Shopify collections.'
    )
  }
}

async function fetchShopifyPublicationIds(): Promise<Array<{ id: string; name: string }>> {
  const out: Array<{ id: string; name: string }> = []
  let cursor: string | null = null
  let pages = 0

  while (pages < 4) {
    pages += 1
    const data: PublicationsResponse = await runShopifyGraphql<PublicationsResponse>(
      PUBLICATIONS_QUERY,
      { cursor }
    )
    for (const edge of data.publications?.edges ?? []) {
      const id = String(edge?.node?.id ?? '').trim()
      if (!id) continue
      out.push({
        id,
        name: String(edge?.node?.name ?? '').trim() || id,
      })
    }
    const hasNextPage = Boolean(data.publications?.pageInfo?.hasNextPage)
    const endCursor: string | null = data.publications?.pageInfo?.endCursor ?? null
    if (!hasNextPage || !endCursor) break
    cursor = endCursor
  }

  return out
}

/**
 * Enable the product on all Shopify sales channels / catalogs (Publishing).
 * Product status stays DRAFT — channels are enabled but the product is not live until Active.
 */
async function publishProductToAllSalesChannels(productId: string): Promise<string[]> {
  const publications = await fetchShopifyPublicationIds()
  if (publications.length === 0) return []

  const data = await runShopifyGraphql<PublishablePublishResponse>(PUBLISHABLE_PUBLISH_MUTATION, {
    id: productId,
    input: publications.map((row) => ({ publicationId: row.id })),
  })

  const userErrors = data.publishablePublish?.userErrors ?? []
  if (userErrors.length > 0) {
    throw new Error(
      userErrors.map((entry) => entry.message).filter(Boolean).join(' ') ||
        'Failed to enable Shopify sales channels for the product.'
    )
  }

  return publications.map((row) => row.name)
}

export async function createShopifyProductFromDetail(
  product: ProductDetail,
  options?: { sizeChartImage?: ShopifySizeChartImageInput | null }
): Promise<ShopifyProductCreateResult> {
  const title = product.title.trim()
  if (!title) throw new Error('Product title is required.')

  const handle = productToShopifyHandle(product.title, product.item_code)
  await assertShopifyHandleAvailable(handle)

  const locationId = await fetchPrimaryShopifyLocationId()
  const input = buildShopifyProductSetInput(product, locationId)

  const data: ProductSetResponse = await runShopifyGraphql<ProductSetResponse>(PRODUCT_SET_MUTATION, { input })
  const userErrors = data.productSet?.userErrors ?? []
  if (userErrors.length > 0) {
    throw new Error(userErrors.map((entry) => entry.message).filter(Boolean).join(' ') || 'Shopify product create failed.')
  }

  const created = data.productSet?.product
  const productId = created?.id
  if (!productId) throw new Error('Shopify product create returned no product.')

  const result: ShopifyProductCreateResult = {
    productId,
    handle: created.handle ?? handle,
    title: created.title ?? title,
    adminUrl: shopifyProductAdminUrl(productId),
    sizeChartMetafield: 'skipped',
    collectionsJoined: [],
    collectionsMissing: [],
    publicationsEnabled: [],
  }

  // Keep status DRAFT (set in productSet input) but enable all sales channels / catalogs.
  try {
    result.publicationsEnabled = await publishProductToAllSalesChannels(productId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/access denied|ACCESS_DENIED|write_publications|read_publications/i.test(message)) {
      result.publicationsWarning =
        'Product was created as Draft, but sales channels could not be enabled. Add read_publications and write_publications on your Shopify app, then reinstall/reauthorize.'
    } else {
      result.publicationsWarning =
        err instanceof Error
          ? err.message
          : 'Product was created as Draft, but sales-channel publishing failed.'
    }
  }

  const collectionHandles = parseCollectionHandles(product.collection_handles)
  if (collectionHandles.length > 0) {
    try {
      const resolved = await resolveCollectionIdsByHandles(collectionHandles)
      result.collectionsJoined = resolved.joined
      result.collectionsMissing = resolved.missing
      if (resolved.ids.length > 0) {
        await joinProductCollections(productId, resolved.ids)
      }
      if (resolved.missing.length > 0) {
        result.collectionsWarning = `Collections not found in Shopify (create them first): ${resolved.missing.join(', ')}`
      }
    } catch (err) {
      result.collectionsWarning =
        err instanceof Error
          ? err.message
          : 'Product was created, but collection assignment failed.'
    }
  }

  const sizeChartImage = options?.sizeChartImage
  if (sizeChartImage?.base64) {
    try {
      const attached = await attachSizeChartImageMetafield({
        productId,
        image: {
          base64: sizeChartImage.base64,
          filename: sizeChartImage.filename,
          alt: sizeChartImage.alt || `${title} size chart`,
        },
      })
      result.sizeChartMetafield = 'set'
      result.sizeChartImageUrl = attached.imageUrl
    } catch (err) {
      result.sizeChartMetafield = 'failed'
      result.sizeChartWarning =
        err instanceof Error
          ? err.message
          : 'Product was created, but the size chart image metafield could not be set.'
    }
  }

  return result
}

export async function createShopifyProductsByColorFromDetail(
  product: ProductDetail,
  options?: { sizeChartImage?: ShopifySizeChartImageInput | null }
): Promise<ShopifyProductCreateResult[]> {
  const groups = new Map<string, { color: string; rows: ProductVariantRow[] }>()
  for (const variant of product.variants_data.rows) {
    const color = variant.color.trim()
    const key = color.toLowerCase()
    if (!key) continue
    const group = groups.get(key) ?? { color, rows: [] }
    group.rows.push(variant)
    groups.set(key, group)
  }
  if (groups.size < 2) {
    throw new Error('Separate product mode requires at least two colors with variants.')
  }

  const colorProducts = [...groups.values()].map(({ color, rows }) => {
    const key = color.toLowerCase()
    return {
      ...product,
      title: `${product.title.trim()} - ${color}`,
      variants_data: {
        ...product.variants_data,
        colors: [color],
        color_codes: { [key]: product.variants_data.color_codes[key] ?? '' },
        rows,
      },
    }
  })

  const handles = colorProducts.map((colorProduct) =>
    productToShopifyHandle(colorProduct.title, colorProduct.item_code)
  )
  if (new Set(handles).size !== handles.length) {
    throw new Error('Some color names produce the same Shopify handle. Correct the color names and try again.')
  }
  await Promise.all(handles.map((handle) => assertShopifyHandleAvailable(handle)))

  const results: ShopifyProductCreateResult[] = []
  for (const colorProduct of colorProducts) {
    try {
      results.push(await createShopifyProductFromDetail(colorProduct, options))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Shopify product creation failed.'
      if (results.length === 0) throw err
      const completedColors = results.map((result) => result.title).join(', ')
      throw new Error(
        `Created ${results.length} of ${colorProducts.length} color products (${completedColors}), but ${colorProduct.title} failed: ${message} Check Shopify before retrying because some products may already exist.`
      )
    }
  }
  return results
}

type PendingShopifyVariant = {
  key: string
  row: ProductVariantRow
}

type ShopifyProductVariantConfiguration = {
  id: string
  title: string
  handle: string
  options: ShopifyVariantUpdateOption[]
  variants: ShopifyVariantUpdateSelectedOption[][]
}

async function fetchShopifyVariantReferences(): Promise<{
  skuSet: Set<string>
  productsBySku: Map<string, ShopifyProductVariantReference[]>
}> {
  const skuSet = new Set<string>()
  const productsBySku = new Map<string, ShopifyProductVariantReference[]>()
  let cursor: string | null = null

  for (;;) {
    const data: ShopifyProductVariantReferencesResponse =
      await runShopifyGraphql<ShopifyProductVariantReferencesResponse>(
      SHOPIFY_SKU_PRODUCT_REFERENCES_QUERY,
      { cursor, query: SHOPIFY_VARIANTS_STATUS_QUERY }
      )
    const connection = data.productVariants
    for (const edge of connection?.edges ?? []) {
      const sku = normalizeShopifySku(edge?.node?.sku)
      const productId = String(edge?.node?.product?.id ?? '').trim()
      if (!sku || !productId) continue
      skuSet.add(sku)
      const reference: ShopifyProductVariantReference = {
        productId,
        title: String(edge?.node?.product?.title ?? '').trim(),
        handle: String(edge?.node?.product?.handle ?? '').trim(),
      }
      const references = productsBySku.get(sku) ?? []
      if (!references.some((item) => item.productId === productId)) references.push(reference)
      productsBySku.set(sku, references)
    }

    if (!connection?.pageInfo?.hasNextPage) break
    cursor = connection.pageInfo.endCursor ?? null
    if (!cursor) break
  }

  return { skuSet, productsBySku }
}

function buildShopifyVariantUpdateCandidate(
  reference: ShopifyProductVariantReference,
  matchedSkuCount: number
): ShopifyVariantUpdateCandidate {
  return {
    ...reference,
    adminUrl: shopifyProductAdminUrl(reference.productId),
    matchedSkuCount,
  }
}

function buildPendingShopifyVariants(
  product: ShopifyVariantUpdateSource,
  posRows: PosStockItem[],
  shopifySkuSet: Set<string>
): { variants: PendingShopifyVariant[]; skippedNoSkuCount: number } {
  const variantsBySku = new Map<string, PendingShopifyVariant>()
  let skippedNoSkuCount = 0

  for (const posRow of posRows) {
    const sku = normalizeShopifySku(posRow.sku)
    if (!sku) {
      skippedNoSkuCount += 1
      continue
    }
    if (shopifySkuSet.has(sku)) continue

    const color = posRow.color.trim()
    const size = posRow.size.trim()
    if (!color) throw new Error(`POS variant ${sku} has no color, so it cannot be added to Shopify.`)

    const row: ProductVariantRow = {
      color,
      size,
      sku: posRow.sku.trim(),
      barcode: posRow.barcode.trim(),
      sale_price: formatShopifyExportPrice(posRow.sale_price ?? product.sale_price),
      retail_price: formatShopifyExportPrice(posRow.base_price ?? product.retail_price),
      quantity: String(posRow.quantity),
    }
    const key = `${color.toLowerCase()}\0${size.toLowerCase()}`
    const existing = variantsBySku.get(sku)
    if (existing) {
      if (existing.key !== key) {
        throw new Error(`POS SKU ${sku} is assigned to more than one color or size.`)
      }
      continue
    }
    variantsBySku.set(sku, { key, row })
  }

  return { variants: [...variantsBySku.values()], skippedNoSkuCount }
}

async function fetchShopifyProductVariantConfiguration(
  productId: string
): Promise<ShopifyProductVariantConfiguration> {
  let cursor: string | null = null
  let product: ShopifyProductVariantOptionsResponse['product'] = null
  const variants: ShopifyVariantUpdateSelectedOption[][] = []

  for (;;) {
    const data: ShopifyProductVariantOptionsResponse =
      await runShopifyGraphql<ShopifyProductVariantOptionsResponse>(
      SHOPIFY_PRODUCT_VARIANTS_QUERY,
      { id: productId, cursor }
      )
    const currentProduct = data.product
    if (!currentProduct) throw new Error('The selected Shopify product could not be found.')
    product = currentProduct
    for (const edge of currentProduct.variants?.edges ?? []) {
      variants.push(edge?.node?.selectedOptions ?? [])
    }
    const pageInfo = currentProduct.variants?.pageInfo
    if (!pageInfo?.hasNextPage) break
    cursor = pageInfo.endCursor ?? null
    if (!cursor) break
  }

  if (!product?.id || !product.title || !product.handle) {
    throw new Error('Shopify returned incomplete information for the selected product.')
  }

  return {
    id: product.id,
    title: product.title,
    handle: product.handle,
    options: product.options ?? [],
    variants,
  }
}

function optionValue(
  selectedOptions: ShopifyVariantUpdateSelectedOption[],
  optionName: string
): string {
  return (
    selectedOptions.find(
      (option) => String(option.name ?? '').trim().toLowerCase() === optionName.toLowerCase()
    )?.value ?? ''
  )
}

async function prepareShopifyVariantUpdate(
  product: ShopifyVariantUpdateSource,
  posRows: PosStockItem[],
  targetProductId?: string
): Promise<{
  preview: ShopifyVariantUpdatePreview
  variants: ProductVariantRow[]
  configuration: ShopifyProductVariantConfiguration | null
}> {
  const { skuSet, productsBySku } = await fetchShopifyVariantReferences()
  const { variants: pendingVariants, skippedNoSkuCount } = buildPendingShopifyVariants(
    product,
    posRows,
    skuSet
  )
  const countsByProduct = new Map<
    string,
    { reference: ShopifyProductVariantReference; skus: Set<string> }
  >()
  const posSkus = new Set(posRows.map((row) => normalizeShopifySku(row.sku)).filter(Boolean))

  for (const sku of posSkus) {
    for (const reference of productsBySku.get(sku) ?? []) {
      const current = countsByProduct.get(reference.productId) ?? {
        reference,
        skus: new Set<string>(),
      }
      current.skus.add(sku)
      countsByProduct.set(reference.productId, current)
    }
  }

  let candidates = [...countsByProduct.values()]
    .map(({ reference, skus }) => buildShopifyVariantUpdateCandidate(reference, skus.size))
    .sort((a, b) => b.matchedSkuCount - a.matchedSkuCount || a.title.localeCompare(b.title))

  if (candidates.length > 0) {
    const maxMatches = candidates[0].matchedSkuCount
    candidates = candidates.filter((candidate) => candidate.matchedSkuCount === maxMatches)
  } else {
    const handle = productToShopifyHandle(product.title, product.item_code)
    const data = await runShopifyGraphql<ProductByHandleResponse>(PRODUCT_BY_HANDLE_QUERY, { handle })
    const reference = data.productByHandle
    if (!reference?.id || !reference.handle) {
      throw new Error(
        'No existing Shopify product was found from the POS SKUs or product handle. Create the Shopify product first.'
      )
    }
    candidates = [
      buildShopifyVariantUpdateCandidate(
        {
          productId: reference.id,
          handle: reference.handle,
          title: String(reference.title ?? product.title).trim(),
        },
        0
      ),
    ]
  }

  if (targetProductId && !candidates.some((candidate) => candidate.productId === targetProductId)) {
    throw new Error('The selected Shopify product is no longer a valid match. Check coverage and try again.')
  }

  if (candidates.length > 1 && !targetProductId) {
    return {
      preview: {
        candidates,
        selectionRequired: true,
        targetProduct: null,
        variantsToAdd: pendingVariants.map(({ row }) => ({
          color: row.color,
          size: row.size,
          sku: row.sku,
          barcode: row.barcode,
          quantity: row.quantity,
        })),
        skippedNoSkuCount,
      },
      variants: [],
      configuration: null,
    }
  }

  const targetProduct = targetProductId
    ? candidates.find((candidate) => candidate.productId === targetProductId)!
    : candidates[0]
  const configuration = await fetchShopifyProductVariantConfiguration(targetProduct.productId)
  const colorOption = configuration.options.find(
    (option) => String(option.name ?? '').trim().toLowerCase() === 'color'
  )
  const sizeOption = configuration.options.find(
    (option) => String(option.name ?? '').trim().toLowerCase() === 'size'
  )
  if (!colorOption?.name) {
    throw new Error(
      'The selected Shopify product has no Color option. Its option setup must be corrected before variants can be added.'
    )
  }
  if (configuration.options.length > (sizeOption ? 2 : 1)) {
    throw new Error(
      'The selected Shopify product has additional options that POS cannot fill. No variants were added.'
    )
  }
  if (!sizeOption && pendingVariants.some(({ row }) => row.size)) {
    throw new Error(
      'The selected Shopify product has no Size option for these POS variants. No variants were added.'
    )
  }
  if (sizeOption && pendingVariants.some(({ row }) => !row.size)) {
    throw new Error(
      'Some POS variants have no size, but the selected Shopify product requires one. No variants were added.'
    )
  }

  const existingCombinations = new Map<string, string>()
  for (const selectedOptions of configuration.variants) {
    const color = optionValue(selectedOptions, colorOption.name)
    const size = sizeOption?.name ? optionValue(selectedOptions, sizeOption.name) : ''
    if (color) {
      existingCombinations.set(
        `${color.toLowerCase()}\0${size.toLowerCase()}`,
        selectedOptions.map((option) => option.value).join(' / ')
      )
    }
  }
  const incomingCombinations = new Set<string>()
  for (const { key, row } of pendingVariants) {
    if (existingCombinations.has(key)) {
      throw new Error(
        `Shopify already has the ${row.color}${row.size ? ` / ${row.size}` : ''} option combination on this product. No variants were added.`
      )
    }
    if (incomingCombinations.has(key)) {
      throw new Error(
        `POS contains duplicate ${row.color}${row.size ? ` / ${row.size}` : ''} variants. Correct POS variants before updating Shopify.`
      )
    }
    incomingCombinations.add(key)
  }

  return {
    preview: {
      candidates,
      selectionRequired: false,
      targetProduct,
      variantsToAdd: pendingVariants.map(({ row }) => ({
        color: row.color,
        size: row.size,
        sku: row.sku,
        barcode: row.barcode,
        quantity: row.quantity,
      })),
      skippedNoSkuCount,
    },
    variants: pendingVariants.map(({ row }) => row),
    configuration,
  }
}

export async function previewMissingShopifyVariants(
  product: ShopifyVariantUpdateSource,
  posRows: PosStockItem[],
  targetProductId?: string
): Promise<ShopifyVariantUpdatePreview> {
  const { preview } = await prepareShopifyVariantUpdate(product, posRows, targetProductId)
  return preview
}

export async function addMissingShopifyVariants(
  product: ShopifyVariantUpdateSource,
  posRows: PosStockItem[],
  targetProductId?: string
): Promise<ShopifyVariantUpdateResult> {
  const { preview, variants, configuration } = await prepareShopifyVariantUpdate(
    product,
    posRows,
    targetProductId
  )
  if (preview.selectionRequired || !preview.targetProduct || !configuration) {
    throw new Error('Choose the Shopify product that should receive the missing variants.')
  }
  if (variants.length === 0) {
    throw new Error('There are no missing POS variants with SKUs to add to Shopify.')
  }

  const colorOption = configuration.options.find(
    (option) => String(option.name ?? '').trim().toLowerCase() === 'color'
  )
  const sizeOption = configuration.options.find(
    (option) => String(option.name ?? '').trim().toLowerCase() === 'size'
  )
  if (!colorOption?.name) {
    throw new Error('The selected Shopify product no longer has a Color option.')
  }
  const locationId = await fetchPrimaryShopifyLocationId()
  const inputs = variants.map((variant) => {
    const { sale, retail } = resolveVariantPrices(product, variant)
    const input: Record<string, unknown> = {
      optionValues: [
        { optionName: colorOption.name, name: variant.color },
        ...(sizeOption?.name ? [{ optionName: sizeOption.name, name: variant.size }] : []),
      ],
      inventoryItem: {
        ...buildInventoryItemInput(product.variant_grams),
        sku: variant.sku,
      },
      price: formatShopifyExportPrice(sale) || '0.00',
      inventoryPolicy: 'DENY',
      taxable: false,
      inventoryQuantities: [
        {
          locationId,
          name: 'available',
          quantity: parseVariantQuantity(variant.quantity),
        },
      ],
    }
    const compareAtPrice = formatShopifyExportPrice(retail)
    if (compareAtPrice) input.compareAtPrice = compareAtPrice
    if (variant.barcode) input.barcode = variant.barcode
    return input
  })

  const chunkSize = 50
  let addedVariantCount = 0
  for (let index = 0; index < inputs.length; index += chunkSize) {
    const chunk = inputs.slice(index, index + chunkSize)
    try {
      const data = await runShopifyGraphql<ShopifyProductVariantsBulkCreateResponse>(
        PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
        { productId: preview.targetProduct.productId, variants: chunk }
      )
      const payload = data.productVariantsBulkCreate
      const createdCount = payload?.productVariants?.length ?? 0
      addedVariantCount += createdCount
      const errors = payload?.userErrors ?? []
      if (errors.length > 0 || createdCount !== chunk.length) {
        const details = errors.map((error) => error.message).filter(Boolean).join(' ')
        throw new Error(details || 'Shopify did not confirm every requested variant.')
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Shopify variant creation failed.'
      if (addedVariantCount > 0) {
        throw new Error(
          `Added ${addedVariantCount} of ${variants.length} variants to Shopify; the remaining variants failed: ${detail} Refresh coverage before retrying.`
        )
      }
      throw error
    }
  }

  return {
    productId: configuration.id,
    handle: configuration.handle,
    title: configuration.title,
    adminUrl: shopifyProductAdminUrl(configuration.id),
    addedVariantCount,
  }
}
