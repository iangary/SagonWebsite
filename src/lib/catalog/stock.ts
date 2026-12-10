/**
 * 可售判斷。純函式、不碰資料庫，所以獨立出來 —— queries.ts 是 server-only，
 * 而 ProductCard 也會在 client component（首頁的商品推薦）裡算繪。
 */

/** 單行數量上限，與購物車 Server Action 的驗證一致 */
export const MAX_LINE_QTY = 99

type PreorderFields = { preorderEnabled: boolean; preorderQuota: number | null }

/** 商品是否還有任何一個變體有現貨 */
export function hasStock(product: {
  variants: { stock: number; reservedStock: number; isActive: boolean }[]
}): boolean {
  return product.variants.some((v) => v.isActive && v.stock - v.reservedStock > 0)
}

/** 這個規格現在接不接預購：有開預購，而且名額還沒用完（null 表示不限） */
export function acceptsPreorder(variant: PreorderFields): boolean {
  return variant.preorderEnabled && (variant.preorderQuota === null || variant.preorderQuota > 0)
}

/**
 * 一行最多能放幾件。
 *
 * 現貨不夠時整行轉預購（見 lib/cart 的 isPreorderLine），所以上限是
 * 「全用現貨」與「全用預購名額」兩者取大，而不是相加。
 */
export function maxLineQty(
  variant: { stock: number; reservedStock: number } & PreorderFields,
): number {
  const available = Math.max(0, variant.stock - variant.reservedStock)
  if (!variant.preorderEnabled) return Math.min(available, MAX_LINE_QTY)
  if (variant.preorderQuota === null) return MAX_LINE_QTY
  return Math.min(Math.max(available, variant.preorderQuota), MAX_LINE_QTY)
}

/** 商品是否還能買：有現貨，或有上架中的規格還接預購 */
export function isPurchasable(product: {
  variants: ({ stock: number; reservedStock: number; isActive: boolean } & PreorderFields)[]
}): boolean {
  return hasStock(product) || product.variants.some((v) => v.isActive && acceptsPreorder(v))
}
