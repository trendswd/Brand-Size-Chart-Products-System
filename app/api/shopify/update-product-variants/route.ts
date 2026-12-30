import { NextRequest, NextResponse } from 'next/server'
import { getCookieName, verifySession } from '@/lib/auth'
import { normalizeProductStatus, PRODUCT_STATUS } from '@/lib/productDetails'
import {
  addMissingShopifyVariants,
  previewMissingShopifyVariants,
  type ShopifyVariantUpdateSource,
} from '@/lib/shopifyProductPush'
import { fetchPosStockRowsByNameServer } from '@/lib/posStockServer'
import { posStockBrandFromRows } from '@/lib/posStockProductLookup'
import { resolveShopifyStoreForBrand } from '@/lib/productShopifyStore'
import { shopifyStoreErrorStatus } from '@/lib/shopifyStoreAction'
import { runWithShopifyStoreDomain } from '@/lib/shopifyStoreContext'
import { getSupabaseAdmin } from '@/lib/supabase-server'

export const maxDuration = 300

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
}

const PRODUCTS_DETAILS_PAGE_KEY = 'products-details'
const PRODUCT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHOPIFY_PRODUCT_ID_PATTERN = /^gid:\/\/shopify\/Product\/\d+$/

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

async function canEditProductsDetails(userId: string, role: string): Promise<boolean> {
  if (role === 'admin') return true
  if (role === 'viewer') return false
  const { data } = await getSupabaseAdmin()
    .from('user_permissions')
    .select('can_edit')
    .eq('user_id', userId)
    .eq('page_key', PRODUCTS_DETAILS_PAGE_KEY)
    .maybeSingle()
  return !!data?.can_edit
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export async function POST(request: NextRequest) {
  const session = await getSession(request)
  if (!session) return unauthorized()
  if (!(await canEditProductsDetails(session.userId, session.role))) return forbidden()

  const body = (await request.json().catch(() => ({}))) as {
    id?: unknown
    mode?: unknown
    targetProductId?: unknown
  }
  const productId = typeof body.id === 'string' ? body.id.trim() : ''
  const mode = body.mode
  const targetProductId =
    typeof body.targetProductId === 'string' ? body.targetProductId.trim() : ''

  if (!PRODUCT_ID_PATTERN.test(productId)) return badRequest('Product ID is invalid.')
  if (mode !== 'preview' && mode !== 'apply') return badRequest('Update mode is invalid.')
  if (targetProductId && !SHOPIFY_PRODUCT_ID_PATTERN.test(targetProductId)) {
    return badRequest('Shopify product ID is invalid.')
  }

  try {
    const { data, error } = await getSupabaseAdmin()
      .from('product_details')
      .select('id, title, item_code, status, sale_price, retail_price, variant_grams')
      .eq('id', productId)
      .maybeSingle()

    if (error) throw new Error(error.message)
    if (!data) return NextResponse.json({ error: 'Product not found.' }, { status: 404, headers: NO_STORE_HEADERS })
    if (normalizeProductStatus(data.status) !== PRODUCT_STATUS.updated) {
      return NextResponse.json(
        { error: 'Only products marked Updated can add missing Shopify variants.' },
        { status: 409, headers: NO_STORE_HEADERS }
      )
    }

    const source: ShopifyVariantUpdateSource = {
      title: String(data.title ?? '').trim(),
      item_code: String(data.item_code ?? '').trim(),
      sale_price: optionalNumber(data.sale_price),
      retail_price: optionalNumber(data.retail_price),
      variant_grams: optionalNumber(data.variant_grams),
    }
    if (!source.item_code) return badRequest('Product Item Code is required.')

    const posRows = await fetchPosStockRowsByNameServer(source.item_code)
    const brand = posStockBrandFromRows(posRows)
    if (!brand) {
      throw new Error(`POS Brand was not found for Item Code "${source.item_code}".`)
    }
    const store = await resolveShopifyStoreForBrand(brand)

    if (mode === 'preview') {
      const preview = await runWithShopifyStoreDomain(store.domain, () =>
        previewMissingShopifyVariants(source, posRows, targetProductId || undefined)
      )
      return NextResponse.json(
        { ...preview, storeName: store.shop_name || store.domain },
        { headers: NO_STORE_HEADERS }
      )
    }

    const result = await runWithShopifyStoreDomain(store.domain, () =>
      addMissingShopifyVariants(source, posRows, targetProductId || undefined)
    )
    return NextResponse.json(
      { ...result, storeName: store.shop_name || store.domain },
      { headers: NO_STORE_HEADERS }
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update Shopify variants.'
    return NextResponse.json(
      { error: message },
      { status: shopifyStoreErrorStatus(message), headers: NO_STORE_HEADERS }
    )
  }
}
