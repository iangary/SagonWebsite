import { authenticate, apiError, apiOk, readJson, zodDetails } from '@/lib/product-api/http'
import { getProduct, updateProductFromApi, updateProductSchema } from '@/lib/product-api/products'

export const dynamic = 'force-dynamic'

/**
 * GET   /api/v1/products/:idOrSlug  單一商品
 * PATCH /api/v1/products/:idOrSlug  改上下架狀態與文案（價格、庫存不在這裡）
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response

  const { id } = await ctx.params
  const product = await getProduct(decodeURIComponent(id))
  if (!product) return apiError('not_found', '找不到這個商品')
  return apiOk({ product })
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response

  const body = await readJson(req)
  if ('error' in body) return body.error

  const parsed = updateProductSchema.safeParse(body.data)
  if (!parsed.success) return apiError('invalid_request', '欄位不正確', zodDetails(parsed.error))

  const { id } = await ctx.params
  try {
    const product = await updateProductFromApi(decodeURIComponent(id), parsed.data, auth.client)
    if (!product) return apiError('not_found', '找不到這個商品')
    return apiOk({ product })
  } catch (error) {
    console.error('[product-api] 修改商品失敗', error)
    return apiError('internal_error', '伺服器錯誤')
  }
}
