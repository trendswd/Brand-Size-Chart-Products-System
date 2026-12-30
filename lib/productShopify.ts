import type {
  ShopifyProductCreateResult,
  ShopifyVariantUpdatePreview,
  ShopifyVariantUpdateResult,
} from '@/lib/shopifyProductPush'

export type CreateProductOnShopifyInput = {
  id: string
  colorMode?: 'single' | 'separate'
  /** Raw base64 PNG for the linked size chart (no data-URL prefix). */
  sizeChartImageBase64?: string
  sizeChartImageFilename?: string
}

export type CreateProductOnShopifyResult = ShopifyProductCreateResult & {
  brand?: string
  colorProducts?: ShopifyProductCreateResult[]
}

export type ProductShopifyColorCoverage = {
  missingVariantCount: number
  presentVariantCount: number
  missingColors: string[]
}

export type ProductShopifyColorCoverageResult = {
  coverageByProductId: Record<string, ProductShopifyColorCoverage>
  unavailableProductIds: string[]
}

export type ShopifyVariantUpdatePreviewResponse = ShopifyVariantUpdatePreview & {
  storeName: string
}

export type ShopifyVariantUpdateResultResponse = ShopifyVariantUpdateResult & {
  storeName: string
}

export async function createProductOnShopify(
  input: CreateProductOnShopifyInput
): Promise<CreateProductOnShopifyResult> {
  const res = await fetch('/api/shopify/create-product', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })

  const payload = (await res.json().catch(() => ({}))) as CreateProductOnShopifyResult & { error?: string }
  if (!res.ok) {
    throw new Error(payload.error || 'Failed to create product on Shopify.')
  }

  return payload
}

export async function fetchProductShopifyColorCoverage(
  productIds: string[]
): Promise<ProductShopifyColorCoverageResult> {
  const res = await fetch('/api/products/shopify-color-coverage', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productIds }),
  })

  const payload = (await res.json().catch(() => ({}))) as ProductShopifyColorCoverageResult & {
    error?: string
  }
  if (!res.ok) {
    throw new Error(payload.error || 'Failed to check Shopify color coverage.')
  }
  return payload
}

export async function requestShopifyVariantUpdatePreview(
  id: string,
  targetProductId?: string
): Promise<ShopifyVariantUpdatePreviewResponse> {
  const res = await fetch('/api/shopify/update-product-variants', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, mode: 'preview', targetProductId }),
  })

  const payload = (await res.json().catch(() => ({}))) as ShopifyVariantUpdatePreviewResponse & {
    error?: string
  }
  if (!res.ok) {
    throw new Error(payload.error || 'Failed to prepare Shopify variant update.')
  }
  return payload
}

export async function applyShopifyVariantUpdate(
  id: string,
  targetProductId: string
): Promise<ShopifyVariantUpdateResultResponse> {
  const res = await fetch('/api/shopify/update-product-variants', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, mode: 'apply', targetProductId }),
  })

  const payload = (await res.json().catch(() => ({}))) as ShopifyVariantUpdateResultResponse & {
    error?: string
  }
  if (!res.ok) {
    throw new Error(payload.error || 'Failed to add missing variants to Shopify.')
  }
  return payload
}
