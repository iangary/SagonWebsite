import { authenticate, apiError, apiOk, readJson, zodDetails } from '@/lib/product-api/http'
import { applyInventory, inventorySchema } from '@/lib/product-api/inventory'

export const dynamic = 'force-dynamic'

/**
 * POST /api/v1/inventory  以 SKU 批次設定或增減庫存，整批全有或全無。
 *
 * body: { "items": [{ "sku": "SG-ABC123", "stock": 12 }, { "sku": "SG-XYZ789", "adjust": -2 }] }
 */
export async function POST(req: Request) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response

  const body = await readJson(req)
  if ('error' in body) return body.error

  const parsed = inventorySchema.safeParse(body.data)
  if (!parsed.success) return apiError('invalid_request', '欄位不正確', zodDetails(parsed.error))

  try {
    const result = await applyInventory(parsed.data, auth.client)
    if (result.kind === 'rejected') {
      const allMissing = result.problems.every((p) => p.reason === 'not_found')
      return apiError(
        allMissing ? 'not_found' : 'stock_conflict',
        '有幾筆不能套用，整批都沒有寫入，修正後請整批重送',
        result.problems,
      )
    }
    return apiOk({ items: result.changes })
  } catch (error) {
    console.error('[product-api] 更新庫存失敗', error)
    return apiError('internal_error', '伺服器錯誤，整批都沒有寫入')
  }
}
