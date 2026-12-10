import {
  apiError,
  apiOk,
  authenticate,
  limitCreates,
  readJson,
  zodDetails,
} from '@/lib/product-api/http'
import {
  createProductFromApi,
  createProductSchema,
  listProducts,
  listQuerySchema,
} from '@/lib/product-api/products'

export const dynamic = 'force-dynamic'

/**
 * GET  /api/v1/products?q=&sku=&status=&limit=&cursor=  查商品（含各規格 SKU 與庫存）
 * POST /api/v1/products                                上架新商品
 *
 * 給其他 AI 用的商品 API，格式與範例見 docs/product-api.md。
 */
export async function GET(req: Request) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response

  const params = Object.fromEntries(new URL(req.url).searchParams)
  const parsed = listQuerySchema.safeParse(params)
  if (!parsed.success) return apiError('invalid_request', '查詢參數不正確', zodDetails(parsed.error))

  return apiOk(await listProducts(parsed.data))
}

export async function POST(req: Request) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response
  const limited = await limitCreates(auth.client)
  if (limited) return limited

  const body = await readJson(req)
  if ('error' in body) return body.error

  const parsed = createProductSchema.safeParse(body.data)
  if (!parsed.success) return apiError('invalid_request', '欄位不正確', zodDetails(parsed.error))

  try {
    const result = await createProductFromApi(parsed.data, auth.client)
    switch (result.kind) {
      case 'invalid':
        return apiError('invalid_request', result.message, result.details)
      case 'sku_taken':
        return apiError(
          'conflict',
          'SKU 已經存在。若是重送同一件商品，它已經建好了；要改庫存請用 POST /api/v1/inventory',
          result.existing,
        )
      case 'created':
        return apiOk(
          {
            product: result.product,
            ...(result.imageFailures.length > 0 ? { imageFailures: result.imageFailures } : {}),
          },
          201,
        )
    }
  } catch (error) {
    console.error('[product-api] 上架失敗', error)
    return apiError('internal_error', '伺服器錯誤，商品可能沒有建立，請先用 GET 查詢再決定是否重送')
  }
}
