import 'server-only'
import type { LogisticsSubType, ShippingMethod } from '@prisma/client'
import { db } from '@/lib/db'
import { auth } from '@/lib/auth'
import { getOrCreateCart } from '@/lib/cart'
import { enqueue } from '@/lib/queue'
import { generateMerchantTradeNo } from '@/lib/ecpay/aio'
import { matchCartBundles } from '@/lib/bundles'
import {
  availableShippingMethods,
  getPaymentSettings,
  getShippingSettings,
  holdMinutesFor,
  isBankTransferAvailable,
  isCodAvailable,
  shippingFeesOf,
  type PaymentChoice,
} from '@/lib/shop-settings'
import { formatTransferDeadline } from './bank-transfer'
import { isPurchaseBlocked } from './purchase-block'
import { calculatePricing, COUPON_USER_LIMIT_ERROR, validateCoupon } from './pricing'
import {
  claimPreorderQuota,
  commitOrderReservations,
  reserveStock,
  releaseReservation,
} from './stock'

export interface CreateOrderInput {
  email: string
  phone: string
  recipientName: string
  recipientPhone: string

  shippingMethod: ShippingMethod
  logisticsSubType: LogisticsSubType

  /** 超商取貨：從綠界電子地圖選回來的門市 */
  cvsStoreId?: string
  cvsStoreName?: string
  cvsAddress?: string
  cvsTelephone?: string

  /** 宅配 */
  addressZip?: string
  addressCity?: string
  addressDistrict?: string
  addressLine?: string

  choosePayment: PaymentChoice
  couponCode?: string
  note?: string

  /** 紙本統一發票的抬頭資訊。發票由人工開立、隨包裹寄出。 */
  invoice: {
    isB2B: boolean
    taxId?: string
    companyName?: string
  }
}

export type CreateOrderResult =
  | {
      ok: true
      orderId: string
      orderNo: string
      grandTotal: number
      /** 貨到付款不必去綠界，前台要導去訂單結果頁而不是收銀台 */
      isCod: boolean
      /** 不經綠界的付款方式（貨到付款、銀行匯款）沒有收銀台可以去 */
      needsGateway: boolean
    }
  | { ok: false; error: string }

/**
 * 從購物車成立訂單。
 *
 * **只有會員能下單。** 前台在購物車與結帳頁就會把訪客導去註冊，這裡是最後一道
 * 關卡 —— 直接打 Server Action，或填單途中 session 過期，都要在這裡被擋下。
 *
 * 整段跑在一個交易裡：驗庫存並預扣、建訂單、建付款/物流/發票紀錄、清空購物車。
 * 任何一步失敗就整筆回滾，不會留下「訂單建了但庫存沒扣」這種半套狀態。
 */
export async function createOrderFromCart(input: CreateOrderInput): Promise<CreateOrderResult> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return { ok: false, error: '請先註冊或登入會員再結帳' }

  // 結帳頁已經不給表單，這裡擋直接打 Server Action 的
  if (await isPurchaseBlocked(userId)) {
    return { ok: false, error: '您的帳號已停止購買服務，如有疑問請透過官方 LINE 客服聯繫' }
  }

  const cart = await getOrCreateCart()

  if (cart.items.length === 0) return { ok: false, error: '購物車是空的' }

  // 下單前先確認商品還在架上
  for (const item of cart.items) {
    if (!item.variant.isActive || item.variant.product.status !== 'ACTIVE') {
      return { ok: false, error: `「${item.variant.product.name}」已下架，請從購物車移除` }
    }
  }

  const lines = cart.items.map((item) => ({
    variantId: item.variantId,
    unitPrice: item.variant.price,
    qty: item.qty,
  }))

  const coupon = input.couponCode
    ? await db.coupon.findUnique({ where: { code: input.couponCode.trim().toUpperCase() } })
    : null

  // 組合優惠由伺服器依資料庫的售價與目前上架的組合重算 —— 購物車頁顯示的數字只是預覽
  const bundles = await matchCartBundles(cart.items)

  const subtotal = lines.reduce((s, l) => s + l.unitPrice * l.qty, 0)
  if (coupon) {
    // 折扣碼與組合價並用：門檻看套完組合價後的金額（與 calculatePricing 一致）
    const couponError = validateCoupon(coupon, subtotal - bundles.discount)
    if (couponError) return { ok: false, error: couponError }

    // 這裡只是提早回報。真正的關卡在下面的交易裡 —— 同一個會員連按兩次送出時，
    // 兩個請求在這裡都會數到 0。
    const used = await db.couponRedemption.count({
      where: { couponId: coupon.id, userId },
    })
    if (used >= coupon.perUserLimit) {
      return { ok: false, error: COUPON_USER_LIMIT_ERROR }
    }
  }

  const [settings, shipping] = await Promise.all([getPaymentSettings(), getShippingSettings()])
  // 配送方式的開關也是後台設定，結帳頁藏起來不代表沒人直接打 Server Action
  if (!availableShippingMethods(shipping).includes(input.shippingMethod)) {
    return { ok: false, error: '超商取貨目前沒有開放，請改選宅配到府' }
  }
  const isCod = input.choosePayment === 'COD'
  // 匯款到公司帳戶：訂單一樣要等錢進來才出貨，但錢不經綠界，
  // 帳號在下單當下就已經知道，所以不必去收銀台、也不會有取號通知。
  const isBank = input.choosePayment === 'BANK'

  const pricing = calculatePricing({
    lines,
    shippingMethod: input.shippingMethod,
    shippingFees: shippingFeesOf(shipping),
    freeShippingThreshold: shipping.freeShippingThreshold,
    coupon,
    bundleDiscount: bundles.discount,
    codFee: isCod ? settings.codFee : 0,
  })
  if (pricing.couponError) return { ok: false, error: pricing.couponError }

  // 付款方式的開關是後台設定，前端送什麼都要在這裡重驗一次
  if (input.choosePayment === 'COD') {
    if (!isCodAvailable(settings, input.shippingMethod, pricing.grandTotal)) {
      return { ok: false, error: '這筆訂單不適用貨到付款，請改選其他付款方式' }
    }
  } else if (input.choosePayment === 'BANK') {
    if (!isBankTransferAvailable(settings)) {
      return { ok: false, error: '匯款付款目前沒有開放，請改選其他付款方式' }
    }
  } else if (!settings.prepayEnabled || !settings.methods[input.choosePayment]) {
    return { ok: false, error: '這個付款方式目前沒有開放' }
  }

  const orderNo = generateMerchantTradeNo()
  // 預扣有效期必須對齊「消費者實際拿到的付款期限」：
  // 超商代碼可以是好幾天，若照 30 分鐘就取消訂單，
  // 消費者隔天繳費會變成「錢收到了、訂單卻已取消」。
  const reservationMinutes = holdMinutesFor(input.choosePayment, settings)
  const expiresAt = new Date(Date.now() + reservationMinutes * 60 * 1000)

  try {
    const order = await db.$transaction(async (tx) => {
      // 第一件事：鎖住這台購物車，再確認內容和交易外讀到的一樣。
      // 上面的購物車是在交易外讀的 —— 同一個會員從兩個分頁（或網路重送）同時送出時，
      // 兩個請求讀到的都是滿的車，以前會各自成立一張訂單。現在第二個請求會在這裡
      // 等第一個 commit，醒來時車已經被清空，整筆中止。
      // 用 FOR UPDATE（不是 NO KEY UPDATE）：順便擋住同時往這台車加商品，
      // 否則新加的那件會被下面的 deleteMany 一起清掉、卻不在訂單裡。
      await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cart.id} FOR UPDATE`
      const currentItems = await tx.cartItem.findMany({
        where: { cartId: cart.id },
        select: { variantId: true, qty: true },
      })
      if (currentItems.length === 0) throw new CartAlreadyOrderedError()
      if (!sameCartContents(currentItems, cart.items)) throw new CartChangedError()

      // 先預扣庫存。任何一項失敗就把先前扣掉的還回去再中止整筆交易。
      const reserved: { variantId: string; qty: number }[] = []
      // 現貨不夠、但規格開放預購的品項：整行記為預購，不佔庫存（等到貨才出貨），
      // 但要扣預購名額 —— 名額不夠就跟現貨不足一樣整筆中止（交易回滾會把已扣的名額一併還回）
      const preorderItemIds = new Set<string>()
      for (const item of cart.items) {
        const ok = await reserveStock(tx, item.variantId, item.qty)
        if (!ok) {
          if (await claimPreorderQuota(tx, item.variantId, item.qty)) {
            preorderItemIds.add(item.id)
            continue
          }
          for (const r of reserved) await releaseReservation(tx, r.variantId, r.qty)
          throw new OutOfStockError(item.variant.product.name, item.variant.name)
        }
        reserved.push({ variantId: item.variantId, qty: item.qty })
      }

      const created = await tx.order.create({
        data: {
          orderNo,
          userId,
          email: input.email.toLowerCase(),
          phone: input.phone,
          // 貨到付款不等錢進來，直接進備貨；線上付款要等綠界的通知
          status: isCod ? 'PROCESSING' : 'PENDING_PAYMENT',
          subtotal: pricing.subtotal,
          bundleDiscount: pricing.bundleDiscount,
          discountTotal: pricing.discountTotal,
          shippingFee: pricing.shippingFee,
          codFee: pricing.codFee,
          grandTotal: pricing.grandTotal,
          couponId: coupon?.id ?? null,
          shippingMethod: input.shippingMethod,
          note: input.note ?? null,
          recipientName: input.recipientName,
          recipientPhone: input.recipientPhone,
          addressZip: input.addressZip ?? null,
          addressCity: input.addressCity ?? null,
          addressLine:
            input.shippingMethod === 'HOME'
              ? [input.addressDistrict, input.addressLine].filter(Boolean).join('')
              : null,

          items: {
            create: cart.items.map((item) => ({
              variantId: item.variantId,
              productName: item.variant.product.name,
              variantName: item.variant.name,
              sku: item.variant.sku,
              imageUrl: item.variant.product.images[0]?.url ?? null,
              unitPrice: item.variant.price,
              qty: item.qty,
              lineTotal: item.variant.price * item.qty,
              isPreorder: preorderItemIds.has(item.id),
            })),
          },

          // 組合優惠的快照：之後組合改價或刪除，這張訂單的明細都不會變
          bundles: {
            create: bundles.applied.map((b) => ({
              bundleId: b.bundleId,
              name: b.name,
              sets: b.sets,
              price: b.price,
              originalTotal: b.originalTotal,
              discount: b.discount,
            })),
          },

          // 預購行也建一筆 qty 0 的預扣：付款期限與逾期取消都掛在預扣上，
          // 整張都是預購的訂單沒有它就永遠不會被逾期排程取消。qty 0 的 commit／release 不動庫存。
          reservations: {
            create: cart.items.map((item) => ({
              variantId: item.variantId,
              qty: preorderItemIds.has(item.id) ? 0 : item.qty,
              expiresAt,
            })),
          },

          payments: {
            create: {
              // 貨到付款與匯款都不經綠界，但 merchantTradeNo 是唯一鍵，還是給一組好對帳
              merchantTradeNo: isCod
                ? generateMerchantTradeNo('CD')
                : isBank
                  ? generateMerchantTradeNo('BK')
                  : orderNo,
              provider: isCod ? 'COD' : isBank ? 'BANK' : 'ECPAY',
              choosePayment: input.choosePayment,
              amount: pricing.grandTotal,
              // 匯款沒有取號這一步，帳號當下就給了，直接是「等客人轉帳」
              status: isCod ? 'AWAITING_COLLECTION' : isBank ? 'AWAITING_TRANSFER' : 'PENDING',
              // 期限與庫存預扣同一個時間點，畫面才不會說「還能匯」卻已被排程取消
              expireDate: isBank ? formatTransferDeadline(expiresAt) : null,
            },
          },

          shipment: {
            create: {
              logisticsType: input.shippingMethod === 'CVS' ? 'CVS' : 'HOME',
              logisticsSubType: input.logisticsSubType,
              cvsStoreId: input.cvsStoreId ?? null,
              cvsStoreName: input.cvsStoreName ?? null,
              cvsAddress: input.cvsAddress ?? null,
              cvsTelephone: input.cvsTelephone ?? null,
              receiverName: input.recipientName,
              receiverCell: input.recipientPhone,
              receiverZip: input.addressZip ?? null,
              receiverAddress:
                input.shippingMethod === 'HOME'
                  ? [input.addressCity, input.addressDistrict, input.addressLine]
                      .filter(Boolean)
                      .join('')
                  : null,
              status: 'PENDING',
              // 貨到付款：請超商／黑貓代收貨款
              isCollection: isCod,
              goodsAmount: pricing.grandTotal,
            },
          },

          // 紙本統一發票由人工開立隨包裹寄出，這裡只先建紀錄
          invoice: {
            create: {
              isB2B: input.invoice.isB2B,
              taxId: input.invoice.taxId ?? null,
              companyName: input.invoice.companyName ?? null,
              amount: pricing.grandTotal,
              status: 'PENDING',
            },
          },

          // 綠界電子收據，付款成功後由 worker 開立
          receipt: {
            create: {
              amount: pricing.grandTotal,
              status: 'PENDING',
            },
          },
        },
      })

      if (coupon) {
        // 條件式遞增：usageLimit 已滿時 0 rows affected，代表剛好被別人搶走最後一次
        const claimed = await tx.$executeRaw`
          UPDATE coupons
             SET "usedCount" = "usedCount" + 1
           WHERE id = ${coupon.id}
             AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")
        `
        if (claimed !== 1) throw new CouponExhaustedError()

        // 上面的 UPDATE 已經鎖住這張折扣碼的資料列，同一張券的其他下單會排在這裡等到我們 commit。
        // Read Committed 下每個語句都重新取快照，所以等到鎖之後再數，
        // 一定看得到前一筆已經 commit 的兌換 —— 每人限用次數必須在鎖之後才算數。
        const usedByUser = await tx.couponRedemption.count({
          where: { couponId: coupon.id, userId },
        })
        if (usedByUser >= coupon.perUserLimit) throw new CouponUserLimitError()

        await tx.couponRedemption.create({
          data: {
            couponId: coupon.id,
            userId,
            orderId: created.id,
          },
        })
      }

      // 貨到付款沒有付款通知會來，預扣要當場轉實扣 ——
      // 留著預扣會被逾期排程當成「沒付款」而取消整張訂單。
      if (isCod) await commitOrderReservations(tx, created.id)

      // 訂單成立就清空購物車，避免使用者重整結帳頁又下一次
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } })
      await tx.cart.update({ where: { id: cart.id }, data: { couponCode: null } })

      return created
    })

    // 匯款：帳號與期限都要主動寄一封信，客人關掉訂單頁就找不到帳號了
    if (isBank) {
      await enqueue('send-email', { template: 'bank-transfer-info', orderId: order.id })
    }

    // 貨到付款直接進備貨：建物流單（帶代收）與通知信都在這裡發車
    if (isCod) {
      await enqueue('create-shipment', { orderId: order.id })
      await enqueue('send-email', {
        template: 'cod-confirmed',
        orderId: order.id,
      })
    }

    return {
      ok: true,
      orderId: order.id,
      orderNo: order.orderNo,
      grandTotal: order.grandTotal,
      isCod,
      needsGateway: !isCod && !isBank,
    }
  } catch (error) {
    if (error instanceof OutOfStockError) {
      return { ok: false, error: `「${error.productName} ${error.variantName}」庫存不足，請調整數量` }
    }
    if (error instanceof CouponExhaustedError) {
      return { ok: false, error: '折扣碼剛好被兌換完了，請移除後再試一次' }
    }
    if (error instanceof CouponUserLimitError) {
      return { ok: false, error: COUPON_USER_LIMIT_ERROR }
    }
    if (error instanceof CartAlreadyOrderedError) {
      return { ok: false, error: '這筆訂單已經送出了，請到會員中心的訂單紀錄查看' }
    }
    if (error instanceof CartChangedError) {
      return { ok: false, error: '購物車內容剛剛有變動，請重新確認後再送出' }
    }
    throw error
  }
}

class OutOfStockError extends Error {
  constructor(
    readonly productName: string,
    readonly variantName: string,
  ) {
    super('OUT_OF_STOCK')
  }
}

class CouponExhaustedError extends Error {
  constructor() {
    super('COUPON_EXHAUSTED')
  }
}

class CouponUserLimitError extends Error {
  constructor() {
    super('COUPON_USER_LIMIT')
  }
}

/** 等到購物車的鎖時，車已經被另一個請求下單清空 */
class CartAlreadyOrderedError extends Error {
  constructor() {
    super('CART_ALREADY_ORDERED')
  }
}

/** 讀購物車到鎖住購物車之間，內容被改過（另一個分頁加減了商品） */
class CartChangedError extends Error {
  constructor() {
    super('CART_CHANGED')
  }
}

/** 兩份購物車明細的規格與數量是否完全相同（不看順序） */
function sameCartContents(
  a: readonly { variantId: string; qty: number }[],
  b: readonly { variantId: string; qty: number }[],
): boolean {
  if (a.length !== b.length) return false
  const qtyOf = new Map(a.map((item) => [item.variantId, item.qty]))
  return b.every((item) => qtyOf.get(item.variantId) === item.qty)
}
