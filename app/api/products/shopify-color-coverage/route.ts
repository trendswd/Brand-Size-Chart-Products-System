import { NextRequest, NextResponse } from 'next/server'
import { getCookieName, verifySession } from '@/lib/auth'
import { fetchPosStockVariantRowsByNamesServer } from '@/lib/posStockServer'
import { posStockBrandFromRows } from '@/lib/posStockProductLookup'
import { normalizeProductStatus, PRODUCT_STATUS } from '@/lib/productDetails'
import { fetchAllShopifySkuValues, normalizeShopifySku } from '@/lib/shopify'
import { resolveStoreForPosBrand } from '@/lib/shopifyBrandMatch'
import { runWithShopifyStoreDomain } from '@/lib/shopifyStoreContext'
import { listShopifyStoresServer } from '@/lib/shopifyStoresServer'
import { getSupabaseAdmin } from '@/lib/supabase-server'

export const maxDuration = 300

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
}

const PRODUCTS_DETAILS_PAGE_KEY = 'products-details'
const MAX_PRODUCT_IDS = 1000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type CoverageResult = {
  missingVariantCount: number
  presentVariantCount: number
  missingColors: string[]
}

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE_HEADERS })
}

function forbidden() {
  return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE_HEADERS })
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400, headers: NO_STORE_HEADERS })
}

async function getSession(request: NextRequest) {
  const token = request.cookies.get(getCookieName())?.value
  if (!token) return null
  return verifySession(token)
}

async function canViewProductsDetails(userId: string, role: string): Promise<boolean> {
  if (role === 'admin') return true
  const { data } = await getSupabaseAdmin()
    .from('user_permissions')
    .select('can_view, can_edit')
    .eq('user_id', userId)
    .eq('page_key', PRODUCTS_DETAILS_PAGE_KEY)
    .maybeSingle()
  return Boolean(data?.can_view || data?.can_edit)
}

export async function POST(request: NextRequest) {
  const session = await getSession(request)
  if (!session) return unauthorized()
  if (!(await canViewProductsDetails(session.userId, session.role))) return forbidden()

  const body = (await request.json().catch(() => ({}))) as { productIds?: unknown }
  if (!Array.isArray(body.productIds)) return badRequest('Product IDs are required.')
  if (body.productIds.length > MAX_PRODUCT_IDS) return badRequest('Too many product IDs.')

  const productIds = [...new Set(body.productIds.map((id) => String(id ?? '').trim()))]
  if (productIds.some((id) => !UUID_PATTERN.test(id))) return badRequest('Invalid product ID.')
  if (!productIds.length) {
    return NextResponse.json(
      { coverageByProductId: {}, unavailableProductIds: [] },
      { headers: NO_STORE_HEADERS }
    )
  }

  try {
    const { data, error } = await getSupabaseAdmin()
      .from('product_details')
      .select('id, item_code, status')
      .in('id', productIds)

    if (error) throw new Error(error.message)

    const products = (data ?? [])
      .map((row) => ({
        id: String(row.id ?? ''),
        itemCode: String(row.item_code ?? '').trim(),
        status: normalizeProductStatus(row.status),
      }))
      .filter((product) => product.itemCode && product.status === PRODUCT_STATUS.updated)

    const rows = await fetchPosStockVariantRowsByNamesServer(products.map((product) => product.itemCode))
    const rowsByItemCode = new Map<string, typeof rows>()
    for (const row of rows) {
      const key = row.name.trim().toLowerCase()
      if (!key) continue
      const group = rowsByItemCode.get(key) ?? []
      group.push(row)
      rowsByItemCode.set(key, group)
    }

    const stores = await listShopifyStoresServer()
    const targets: Array<{
      productId: string
      rows: typeof rows
      storeDomain: string
    }> = []
    const unavailableProductIds = new Set<string>()

    for (const product of products) {
      const productRows = rowsByItemCode.get(product.itemCode.toLowerCase()) ?? []
      const colors = new Set(productRows.map((row) => row.color.trim().toLowerCase()).filter(Boolean))
      if (!productRows.length || colors.size < 2) {
        if (!productRows.length) unavailableProductIds.add(product.id)
        continue
      }

      const brand = posStockBrandFromRows(productRows)
      const store = brand ? resolveStoreForPosBrand(brand, stores) : null
      if (!store) {
        unavailableProductIds.add(product.id)
        continue
      }
      targets.push({ productId: product.id, rows: productRows, storeDomain: store.domain })
    }

    const skuSetsByStore = new Map<string, Set<string>>()
    const targetDomains = [...new Set(targets.map((target) => target.storeDomain))]
    for (let index = 0; index < targetDomains.length; index += 3) {
      await Promise.all(
        targetDomains.slice(index, index + 3).map(async (domain) => {
          const skuSet = await runWithShopifyStoreDomain(domain, () => fetchAllShopifySkuValues())
          skuSetsByStore.set(domain, skuSet)
        })
      )
    }

    const coverageByProductId: Record<string, CoverageResult> = {}
    for (const target of targets) {
      const shopifySkus = skuSetsByStore.get(target.storeDomain)
      if (!shopifySkus) {
        unavailableProductIds.add(target.productId)
        continue
      }

      const variantsByKey = new Map<
        string,
        { color: string; sku: string; present: boolean }
      >()
      for (const row of target.rows) {
        const color = row.color.trim()
        const sku = normalizeShopifySku(row.sku)
        const key = sku || `no-sku:${color.toLowerCase()}:${row.size.trim().toLowerCase()}:${row.id}`
        if (variantsByKey.has(key)) continue
        variantsByKey.set(key, {
          color,
          sku,
          present: Boolean(sku && shopifySkus.has(sku)),
        })
      }

      const variants = [...variantsByKey.values()]
      const missing = variants.filter((variant) => !variant.present)
      if (!missing.length) continue

      const colorCoverage = new Map<string, { label: string; total: number; missing: number }>()
      for (const variant of variants) {
        const key = variant.color.trim().toLowerCase()
        if (!key) continue
        const existing = colorCoverage.get(key) ?? { label: variant.color.trim(), total: 0, missing: 0 }
        existing.total += 1
        if (!variant.present) existing.missing += 1
        colorCoverage.set(key, existing)
      }

      coverageByProductId[target.productId] = {
        missingVariantCount: missing.length,
        presentVariantCount: variants.length - missing.length,
        missingColors: [...colorCoverage.values()]
          .filter((color) => color.total === color.missing)
          .map((color) => color.label),
      }
    }

    return NextResponse.json(
      { coverageByProductId, unavailableProductIds: [...unavailableProductIds] },
      { headers: NO_STORE_HEADERS }
    )
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to check Shopify color coverage.' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
