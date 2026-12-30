import { getSupabaseAdmin } from '@/lib/supabase-server'

function parseOptionalText(value: unknown): string {
  return String(value ?? '').trim()
}

function escapeIlike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function quoteFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * POS Brand for each Name / Item Code (case-insensitive).
 * Keys in the returned map are lowercase names.
 */
export async function fetchPosBrandsByNamesServer(names: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))]
  const brands: Record<string, string> = {}
  if (unique.length === 0) return brands

  const admin = getSupabaseAdmin()
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += 40) {
    chunks.push(unique.slice(i, i + 40))
  }

  const queriesPerBatch = 5
  for (let i = 0; i < chunks.length; i += queriesPerBatch) {
    const results = await Promise.all(
      chunks.slice(i, i + queriesPerBatch).map(async (chunk) => {
        const { data: exactRows, error: exactError } = await admin
          .from('pos_stock')
          .select('name, brand')
          .in('name', chunk)
        if (exactError) throw new Error(exactError.message)

        const namesWithBrand = new Set(
          (exactRows ?? [])
            .filter((row) => parseOptionalText(row.brand))
            .map((row) => parseOptionalText(row.name).toLowerCase())
        )
        const unmatched = chunk.filter((name) => !namesWithBrand.has(name.toLowerCase()))
        if (unmatched.length === 0) return exactRows ?? []

        const orClause = unmatched
          .map((name) => `name.ilike.${quoteFilterValue(escapeIlike(name))}`)
          .join(',')
        const { data: fallbackRows, error: fallbackError } = await admin
          .from('pos_stock')
          .select('name, brand')
          .or(orClause)
        if (fallbackError) throw new Error(fallbackError.message)
        return [...(exactRows ?? []), ...(fallbackRows ?? [])]
      })
    )
    for (const rows of results) {
      for (const row of rows) {
        const rec = row as Record<string, unknown>
        const name = parseOptionalText(rec.name)
        const brand = parseOptionalText(rec.brand)
        if (!name || !brand) continue
        const key = name.toLowerCase()
        if (!brands[key]) brands[key] = brand
      }
    }
  }
  return brands
}
