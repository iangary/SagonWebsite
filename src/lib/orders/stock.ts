import 'server-only'
import { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { cancelUnpaidOrder } from './cancel'

type Tx = Prisma.TransactionClient

/**
 * 庫存預扣。
 *
 * 用一句帶條件的 UPDATE 完成「檢查 + 佔用」，而不是先 SELECT 再 UPDATE ——
 * 後者在兩個人同時搶最後一件時會雙雙通過檢查而超賣。
 * PostgreSQL 會在 UPDATE 時對該列加鎖，條件不成立就是 0 rows affected，
 * 我們據此判斷庫存不足。
 */
export async function reserveStock(tx: Tx, variantId: string, qty: number): Promise<boolean> {
  const affected = await tx.$executeRaw`
    UPDATE product_variants
       SET "reservedStock" = "reservedStock" + ${qty}
     WHERE id = ${variantId}
       AND "isActive" = true
       AND stock - "reservedStock" >= ${qty}
  `
  return affected === 1
}

/**
 * 佔用預購名額。與 reserveStock 同一招：條件式 UPDATE 一次完成檢查與扣減，
 * 兩個人同時搶最後幾個名額不會雙雙通過。名額是 null（不限）時一律成功、不動數字。
 */
export async function claimPreorderQuota(tx: Tx, variantId: string, qty: number): Promise<boolean> {
  const affected = await tx.$executeRaw`
    UPDATE product_variants
       SET "preorderQuota" = "preorderQuota" - ${qty}
     WHERE id = ${variantId}
       AND "isActive" = true
       AND "preorderEnabled" = true
       AND ("preorderQuota" IS NULL OR "preorderQuota" >= ${qty})
  `
  return affected === 1
}

/**
 * 把一張訂單的預購行佔掉的名額還回去。未付款取消時呼叫。
 * 名額已被後台改成不限（null）的就不必還；null - n 仍是 null，所以照樣跑也無害。
 */
export async function releaseOrderPreorderQuota(tx: Tx, orderId: string): Promise<void> {
  const lines = await tx.orderItem.findMany({
    where: { orderId, isPreorder: true, variantId: { not: null } },
    select: { variantId: true, qty: true },
  })
  for (const line of lines) {
    await tx.$executeRaw`
      UPDATE product_variants
         SET "preorderQuota" = "preorderQuota" + ${line.qty}
       WHERE id = ${line.variantId}
         AND "preorderQuota" IS NOT NULL
    `
  }
}

/**
 * 付款成功：把預扣轉成實際扣減。
 * stock 減掉、reservedStock 也減掉，淨效果是可售數量不變（本來就已經被佔住了）。
 */
export async function commitReservation(tx: Tx, variantId: string, qty: number): Promise<void> {
  await tx.$executeRaw`
    UPDATE product_variants
       SET stock = stock - ${qty},
           "reservedStock" = GREATEST(0, "reservedStock" - ${qty})
     WHERE id = ${variantId}
  `
}

/** 訂單取消或逾期：把佔住的數量還回去。 */
export async function releaseReservation(tx: Tx, variantId: string, qty: number): Promise<void> {
  await tx.$executeRaw`
    UPDATE product_variants
       SET "reservedStock" = GREATEST(0, "reservedStock" - ${qty})
     WHERE id = ${variantId}
  `
}

/**
 * 把一張訂單的所有預扣一次轉為實扣。付款成功時呼叫。
 * 已經 commit 過的會被 where 條件擋掉，所以綠界重送通知不會重複扣庫存。
 */
export async function commitOrderReservations(tx: Tx, orderId: string): Promise<number> {
  const reservations = await tx.stockReservation.findMany({
    where: { orderId, committedAt: null, releasedAt: null },
  })

  for (const reservation of reservations) {
    await commitReservation(tx, reservation.variantId, reservation.qty)
  }

  if (reservations.length > 0) {
    await tx.stockReservation.updateMany({
      where: { id: { in: reservations.map((r) => r.id) } },
      data: { committedAt: new Date() },
    })
  }

  return reservations.length
}

/** 把一張訂單的所有預扣釋放。取消訂單時呼叫。 */
export async function releaseOrderReservations(tx: Tx, orderId: string): Promise<number> {
  const reservations = await tx.stockReservation.findMany({
    where: { orderId, committedAt: null, releasedAt: null },
  })

  for (const reservation of reservations) {
    await releaseReservation(tx, reservation.variantId, reservation.qty)
  }

  if (reservations.length > 0) {
    await tx.stockReservation.updateMany({
      where: { id: { in: reservations.map((r) => r.id) } },
      data: { releasedAt: new Date() },
    })
  }

  return reservations.length
}

/**
 * 掃出所有逾期未付款的訂單，取消它們並把庫存還回去。
 * 由 worker 定期呼叫。
 */
export async function releaseExpiredReservations(): Promise<{
  ordersCancelled: number
  itemsReleased: number
  /** 這一輪真的被取消的訂單 —— worker 只寄信給這些，不能用「最近 N 分鐘取消的」去撈 */
  cancelledOrderIds: string[]
}> {
  const expired = await db.stockReservation.findMany({
    where: {
      expiresAt: { lt: new Date() },
      releasedAt: null,
      committedAt: null,
      order: { status: 'PENDING_PAYMENT' },
    },
    select: { orderId: true },
    distinct: ['orderId'],
  })

  let itemsReleased = 0
  const cancelledOrderIds: string[] = []

  for (const { orderId } of expired) {
    // 掃描到動手之間付款通知可能剛好進來，cancelUnpaidOrder 會用帶條件的 UPDATE 擋掉
    const result = await db.$transaction((tx) => cancelUnpaidOrder(tx, orderId))
    if (!result) continue
    itemsReleased += result.itemsReleased
    cancelledOrderIds.push(orderId)
  }

  return { ordersCancelled: cancelledOrderIds.length, itemsReleased, cancelledOrderIds }
}
