import 'server-only'
import { z } from 'zod'
import { db } from '@/lib/db'
import { audit } from '@/lib/audit'
import { revalidateProductPages } from './products'

/**
 * 批次調整庫存（以 SKU 指定規格）。
 *
 * 每一筆二選一：
 *  - `stock`：直接設成這個數字（盤點後同步）；
 *  - `adjust`：加減（進貨 +20、報廢 -1）。並發時比「先讀再寫」安全。
 *
 * 整批是一個交易，**全部成功或全部不動** —— AI 拿到錯誤清單修正後整批重送即可，
 * 不用去猜哪幾筆已經寫進去了。
 *
 * 庫存不能低於 reservedStock（未付款訂單已經佔住的件數），否則可售量會變負數；
 * 這條規則與後台「規格」編輯相同。
 */

const MAX_ITEMS = 200

const itemSchema = z
  .object({
    sku: z.string().trim().min(1).max(64),
    stock: z.number().int().min(0).max(999_999).optional(),
    adjust: z.number().int().min(-999_999).max(999_999).optional(),
  })
  .refine((i) => (i.stock === undefined) !== (i.adjust === undefined), {
    message: 'stock（設定為）與 adjust（增減）要剛好給一個',
  })

export const inventorySchema = z
  .object({ items: z.array(itemSchema).min(1).max(MAX_ITEMS) })
  .superRefine((data, ctx) => {
    const seen = new Set<string>()
    data.items.forEach((item, i) => {
      if (seen.has(item.sku)) {
        ctx.addIssue({ code: 'custom', message: `SKU「${item.sku}」重複`, path: ['items', i, 'sku'] })
      }
      seen.add(item.sku)
    })
  })

export type InventoryChange = {
  sku: string
  variantId: string
  productId: string
  previousStock: number
  stock: number
  reservedStock: number
  available: number
}

export type InventoryProblem = { sku: string; reason: 'not_found' | 'below_reserved'; message: string }

export type InventoryResult =
  | { kind: 'ok'; changes: InventoryChange[] }
  | { kind: 'rejected'; problems: InventoryProblem[] }

class Rollback extends Error {
  constructor(readonly problems: InventoryProblem[]) {
    super('rollback')
  }
}

type LockedRow = { id: string; sku: string; productId: string; stock: number; reservedStock: number }

export async function applyInventory(
  input: z.infer<typeof inventorySchema>,
  client: string,
): Promise<InventoryResult> {
  const skus = input.items.map((i) => i.sku)

  let changes: InventoryChange[]
  try {
    changes = await db.$transaction(async (tx) => {
      // 鎖住要改的列（依 id 排序避免兩批互鎖），期間下單的 reserveStock 會等這個交易結束，
      // 所以「檢查不低於 reservedStock」與寫入之間不會被插隊。
      const rows = await tx.$queryRaw<LockedRow[]>`
        SELECT id, sku, "productId", stock, "reservedStock"
          FROM product_variants
         WHERE sku = ANY(${skus})
         ORDER BY id
           FOR UPDATE
      `
      const bySku = new Map(rows.map((r) => [r.sku, r]))

      const problems: InventoryProblem[] = []
      const planned: InventoryChange[] = []
      for (const item of input.items) {
        const row = bySku.get(item.sku)
        if (!row) {
          problems.push({ sku: item.sku, reason: 'not_found', message: '找不到這個 SKU' })
          continue
        }
        const next = item.stock ?? row.stock + (item.adjust ?? 0)
        if (next < row.reservedStock || next < 0) {
          problems.push({
            sku: item.sku,
            reason: 'below_reserved',
            message: `目前庫存 ${row.stock}，已有 ${row.reservedStock} 件被未付款訂單佔用，庫存不能低於 ${row.reservedStock}（這次會變成 ${next}）`,
          })
          continue
        }
        planned.push({
          sku: row.sku,
          variantId: row.id,
          productId: row.productId,
          previousStock: row.stock,
          stock: next,
          reservedStock: row.reservedStock,
          available: next - row.reservedStock,
        })
      }
      if (problems.length > 0) throw new Rollback(problems)

      for (const change of planned) {
        if (change.stock === change.previousStock) continue
        await tx.productVariant.update({
          where: { id: change.variantId },
          data: { stock: change.stock },
        })
      }
      return planned
    })
  } catch (error) {
    if (error instanceof Rollback) return { kind: 'rejected', problems: error.problems }
    throw error
  }

  const changed = changes.filter((c) => c.stock !== c.previousStock)
  for (const change of changed) {
    await audit({
      userId: null,
      action: 'variant.stock',
      entity: 'ProductVariant',
      entityId: change.variantId,
      before: { stock: change.previousStock },
      after: { apiClient: client, sku: change.sku, stock: change.stock },
    })
  }

  if (changed.length > 0) {
    const products = await db.product.findMany({
      where: { id: { in: [...new Set(changed.map((c) => c.productId))] } },
      select: { slug: true },
    })
    revalidateProductPages(products.map((p) => p.slug))
  }

  return { kind: 'ok', changes }
}
