import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', async () => (await import('./mocks')).authMockModule())
vi.mock('next/cache', async () => (await import('./mocks')).nextCacheMockModule())
vi.mock('next/headers', async () => (await import('./mocks')).nextHeadersMockModule())
vi.mock('next-intl/server', async () => (await import('./mocks')).nextIntlServerMockModule())
vi.mock('@/lib/queue', async () => (await import('./mocks')).queueMockModule())

// 權限應該在任何副作用之前就擋下來；磁碟相關的函式仍然換成 spy，
// 萬一哪天有 action 把 requireAdmin 寫在後面，測試會失敗而不是弄髒檔案系統。
const { saveProductImagesMock, deleteUploadedFileMock, deleteProductImageDirMock } = vi.hoisted(
  () => ({
    saveProductImagesMock: vi.fn(),
    deleteUploadedFileMock: vi.fn(async () => {}),
    deleteProductImageDirMock: vi.fn(async () => {}),
  }),
)

vi.mock('@/lib/uploads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/uploads')>()
  return {
    ...actual,
    saveProductImages: saveProductImagesMock,
    deleteUploadedFile: deleteUploadedFileMock,
    deleteProductImageDir: deleteProductImageDirMock,
  }
})

import { db } from '@/lib/db'
import * as chatActions from '@/app/admin/chat/actions'
import * as couponsActions from '@/app/admin/coupons/actions'
import * as fitChartActions from '@/app/admin/fit-chart/actions'
import * as ordersActions from '@/app/admin/orders/actions'
import * as productsActions from '@/app/admin/products/actions'
import * as refundsActions from '@/app/admin/refunds/actions'
import * as settingsActions from '@/app/admin/settings/actions'
import * as reviewsActions from '@/app/admin/reviews/actions'
import * as taxonomyActions from '@/app/admin/taxonomy/actions'
import * as webhooksActions from '@/app/admin/webhooks/actions'
import {
  createTestCoupon,
  createTestOrder,
  createTestProduct,
  createTestUser,
} from '../factories'
import { mockAuthUser, resetCookieJar } from './mocks'
import type { User } from '@prisma/client'

/**
 * 後台權限全面掃描（檢核表 N-01）。
 *
 * 目標很單純：**每一支** admin server action，訪客與一般會員呼叫都必須被擋。
 * 所以這裡不是逐一寫測試，而是列一張表把所有 admin actions 檔的 export 都掃過；
 * 最後一條 meta 測試會反過來檢查「表格有沒有漏掉某支 action」——
 * 新增 action 卻忘了想權限的話，這條會紅。
 *
 * 傳進去的 id 一律是假的：權限檢查在最前面，根本不會走到查資料那一步。
 * 這也順便驗證了「不是因為找不到資料才失敗」。
 */

const EMPTY_FORM_STATE = { ok: false } as const

function formDataFrom(entries: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [key, value] of Object.entries(entries)) fd.append(key, value)
  return fd
}

/** 所有後台 actions 模組，meta 測試用它反查有沒有漏掉的 export */
const ACTION_MODULES: Record<string, Record<string, unknown>> = {
  orders: ordersActions,
  refunds: refundsActions,
  settings: settingsActions,
  products: productsActions,
  coupons: couponsActions,
  taxonomy: taxonomyActions,
  reviews: reviewsActions,
  webhooks: webhooksActions,
  chat: chatActions,
  fitChart: fitChartActions,
}

type AdminActionCase = { name: string; run: () => Promise<unknown> }

const ADMIN_ACTIONS: AdminActionCase[] = [
  // --- src/app/admin/orders/actions.ts ---
  { name: 'orders.adminCreateShipment', run: () => ordersActions.adminCreateShipment('order-x') },
  {
    name: 'orders.adminRecordTcatShipment',
    run: () => ordersActions.adminRecordTcatShipment('order-x', 'TCAT12345678'),
  },
  {
    name: 'orders.adminRecordInvoice',
    run: () => ordersActions.adminRecordInvoice('order-x', 'AB12345678'),
  },
  { name: 'orders.adminIssueReceipt', run: () => ordersActions.adminIssueReceipt('order-x') },
  {
    name: 'orders.adminVoidReceipt',
    run: () => ordersActions.adminVoidReceipt('order-x', '客人要求取消'),
  },
  {
    name: 'orders.adminUpdateOrderStatus',
    run: () => ordersActions.adminUpdateOrderStatus('order-x', 'SHIPPED'),
  },
  { name: 'orders.adminCancelOrder', run: () => ordersActions.adminCancelOrder('order-x') },
  // 作廢舊寄件單並向綠界重建一張，會產生真實物流單
  {
    name: 'orders.adminRecreateShipment',
    run: () => ordersActions.adminRecreateShipment('order-x'),
  },
  {
    name: 'orders.adminCallTcatPickup',
    run: () => ordersActions.adminCallTcatPickup({ shipmentIds: [], extraParcels: 1, memo: '偷叫的車' }),
  },
  {
    name: 'orders.adminRedownloadTcatLabel',
    run: () => ordersActions.adminRedownloadTcatLabel('order-x'),
  },
  {
    name: 'orders.adminRefreshTcatStatus',
    run: () => ordersActions.adminRefreshTcatStatus('order-x'),
  },
  // 「客戶付款了沒」的兩支：一支去問綠界，一支手動標記貨到付款已收款。
  // 兩支都會動到訂單狀態與庫存，非管理者呼叫必須擋在最前面。
  { name: 'orders.adminSyncPayment', run: () => ordersActions.adminSyncPayment('order-x') },
  {
    name: 'orders.adminMarkCodCollected',
    run: () => ordersActions.adminMarkCodCollected('order-x'),
  },
  // 手動確認「匯款到公司帳戶」已入帳。等於直接把訂單標成已付款並放行出貨，
  // 非管理者呼叫得到的話，任何人都能不付錢把訂單推進出貨流程。
  {
    name: 'orders.adminMarkBankTransferPaid',
    run: () => ordersActions.adminMarkBankTransferPaid('order-x', '偷標的入帳'),
  },

  // --- src/app/admin/refunds/actions.ts ---
  // 退款是直接把錢送出去的動作，權限漏了等於任何人都能發起退款
  {
    name: 'refunds.adminCreateRefund',
    run: () =>
      refundsActions.adminCreateRefund({ orderId: 'order-x', reason: '偷開的退款單' }),
  },
  { name: 'refunds.adminApproveRefund', run: () => refundsActions.adminApproveRefund('refund-x') },
  {
    name: 'refunds.adminCompleteRefund',
    run: () => refundsActions.adminCompleteRefund('refund-x', '偷匯的款'),
  },
  {
    name: 'refunds.adminRejectRefund',
    run: () => refundsActions.adminRejectRefund('refund-x', '偷拒的單'),
  },

  // --- src/app/admin/settings/actions.ts ---
  {
    name: 'settings.saveSettingsAction',
    run: () =>
      settingsActions.saveSettingsAction(
        { ok: false },
        formDataFrom({ codEnabled: 'on', cod_CVS: 'on', codFee: '0' }),
      ),
  },
  {
    name: 'settings.saveShippingSettingsAction',
    run: () =>
      settingsActions.saveShippingSettingsAction(
        { ok: false },
        formDataFrom({ cvsFee: '0', homeFee: '0', freeShippingThreshold: '1' }),
      ),
  },

  // --- src/app/admin/products/actions.ts ---
  {
    name: 'products.createProduct',
    run: () =>
      productsActions.createProduct(
        EMPTY_FORM_STATE,
        formDataFrom({ name: '偷建的商品', price: '100', stock: '1', status: 'DRAFT' }),
      ),
  },
  {
    name: 'products.updateProduct',
    run: () =>
      productsActions.updateProduct(
        EMPTY_FORM_STATE,
        formDataFrom({ id: 'product-x', name: '偷改的商品', status: 'ACTIVE' }),
      ),
  },
  { name: 'products.deleteProduct', run: () => productsActions.deleteProduct('product-x') },
  {
    name: 'products.addVariant',
    run: () =>
      productsActions.addVariant(
        EMPTY_FORM_STATE,
        formDataFrom({ productId: 'product-x', name: '偷加的規格', price: '100', stock: '1' }),
      ),
  },
  {
    name: 'products.updateVariant',
    run: () =>
      productsActions.updateVariant({
        variantId: 'variant-x',
        price: 1,
        stock: 999,
        isActive: true,
      }),
  },
  { name: 'products.deleteVariant', run: () => productsActions.deleteVariant('variant-x') },
  {
    name: 'products.uploadProductImages',
    run: () => {
      const fd = new FormData()
      fd.append('productId', 'product-x')
      fd.append('images', new File(['fake'], 'evil.jpg', { type: 'image/jpeg' }))
      return productsActions.uploadProductImages({ ok: false }, fd)
    },
  },
  {
    name: 'products.uploadDescriptionImages',
    run: () => {
      const fd = new FormData()
      fd.append('productId', 'product-x')
      fd.append('images', new File(['fake'], 'evil.jpg', { type: 'image/jpeg' }))
      return productsActions.uploadDescriptionImages(fd)
    },
  },
  {
    name: 'products.deleteProductImage',
    run: () => productsActions.deleteProductImage('image-x'),
  },
  {
    name: 'products.reorderProductImages',
    run: () => productsActions.reorderProductImages('product-x', ['image-x']),
  },
  {
    name: 'products.setProductCategories',
    run: () => productsActions.setProductCategories('product-x', ['category-x']),
  },

  // --- src/app/admin/coupons/actions.ts ---
  {
    name: 'coupons.createCoupon',
    run: () =>
      couponsActions.createCoupon(
        EMPTY_FORM_STATE,
        formDataFrom({
          code: 'HACKED50',
          type: 'PERCENT',
          value: '50',
          minSubtotal: '0',
          perUserLimit: '1',
        }),
      ),
  },
  { name: 'coupons.toggleCoupon', run: () => couponsActions.toggleCoupon('coupon-x', false) },

  // --- src/app/admin/taxonomy/actions.ts ---
  {
    name: 'taxonomy.saveCategory',
    run: () =>
      taxonomyActions.saveCategory(
        EMPTY_FORM_STATE,
        formDataFrom({ name: '偷建的分類', sortOrder: '0' }),
      ),
  },
  { name: 'taxonomy.deleteCategory', run: () => taxonomyActions.deleteCategory('category-x') },
  {
    name: 'taxonomy.saveBrand',
    run: () =>
      taxonomyActions.saveBrand(
        EMPTY_FORM_STATE,
        formDataFrom({ name: '偷建的品牌', sortOrder: '0' }),
      ),
  },
  { name: 'taxonomy.deleteBrand', run: () => taxonomyActions.deleteBrand('brand-x') },

  // --- src/app/admin/reviews/actions.ts ---
  {
    name: 'reviews.moderateReview',
    run: () => reviewsActions.moderateReview('review-x', 'APPROVED'),
  },

  // --- src/app/admin/webhooks/actions.ts ---
  { name: 'webhooks.retryWebhook', run: () => webhooksActions.retryWebhook('event-x') },

  // --- src/app/admin/chat/actions.ts ---
  {
    name: 'chat.replyToConversation',
    run: () =>
      chatActions.replyToConversation({ conversationId: 'conversation-x', body: '假客服回覆' }),
  },
  {
    name: 'chat.updateConversationStatus',
    run: () => chatActions.updateConversationStatus('conversation-x', 'CLOSED'),
  },

  // --- src/app/admin/fit-chart/actions.ts ---
  // 尺寸對照表上傳：寫入會整份替換商品的適穿資料，預覽也會讀出整張對照表的比對結果
  {
    name: 'fitChart.previewFitChartAction',
    run: () => fitChartActions.previewFitChartAction(fitChartForm()),
  },
  {
    name: 'fitChart.applyFitChartAction',
    run: () => fitChartActions.applyFitChartAction(fitChartForm()),
  },
]

/** 一份「看起來完全合法」的對照表：擋下來的只能是權限，不是檔案格式 */
function fitChartForm(): FormData {
  const fd = new FormData()
  const csv = ['商品代號,尺寸,身高下限(cm),身高上限(cm)', 'some-product,FREE,150,170'].join(String.fromCharCode(10))
  fd.append('file', new File([csv], 'fit-chart.csv', { type: 'text/csv' }))
  fd.append('fingerprint', 'x')
  return fd
}

let customer: User

beforeEach(async () => {
  resetCookieJar()
  vi.clearAllMocks()
  customer = await createTestUser({ role: 'CUSTOMER' })
  mockAuthUser(null)
})

describe('訪客（未登入）呼叫後台 action', () => {
  it.each(ADMIN_ACTIONS)('$name → 拋出 FORBIDDEN', async ({ run }) => {
    mockAuthUser(null)
    await expect(run()).rejects.toThrow('FORBIDDEN')
  })
})

describe('一般會員（CUSTOMER）呼叫後台 action', () => {
  it.each(ADMIN_ACTIONS)('$name → 拋出 FORBIDDEN', async ({ run }) => {
    mockAuthUser({ id: customer.id, role: 'CUSTOMER' })
    await expect(run()).rejects.toThrow('FORBIDDEN')
  })
})

describe('被拒絕的呼叫不留任何痕跡', () => {
  it('掃過全部 action（訪客 + 一般會員）之後：沒有 AuditLog、沒有新資料、沒碰磁碟', async () => {
    for (const identity of [null, { id: customer.id, role: 'CUSTOMER' as const }]) {
      mockAuthUser(identity)
      for (const action of ADMIN_ACTIONS) {
        await expect(action.run()).rejects.toThrow('FORBIDDEN')
      }
    }

    expect(await db.auditLog.count()).toBe(0)
    expect(await db.product.count()).toBe(0)
    expect(await db.productVariant.count()).toBe(0)
    expect(await db.coupon.count()).toBe(0)
    expect(await db.category.count()).toBe(0)
    expect(await db.brand.count()).toBe(0)
    expect(await db.chatMessage.count()).toBe(0)
    expect(await db.productFit.count()).toBe(0)

    expect(saveProductImagesMock).not.toHaveBeenCalled()
    expect(deleteUploadedFileMock).not.toHaveBeenCalled()
    expect(deleteProductImageDirMock).not.toHaveBeenCalled()
  })
})

/**
 * 「被拒絕」本身還不夠 —— 真正要證明的是資料沒有變。
 * 以下四支是破壞性最強的動作，各自帶著真實資料再驗一次。
 */
describe('破壞性動作被拒絕後資料維持原狀', () => {
  const IDENTITIES = [
    { label: '訪客', user: null },
    { label: '一般會員', user: 'customer' as const },
  ]

  function useIdentity(kind: null | 'customer') {
    mockAuthUser(kind === null ? null : { id: customer.id, role: 'CUSTOMER' })
  }

  it.each(IDENTITIES)('$label 刪不掉商品', async ({ user }) => {
    const { product, variants } = await createTestProduct()
    useIdentity(user)

    await expect(productsActions.deleteProduct(product.id)).rejects.toThrow('FORBIDDEN')

    const fresh = await db.product.findUniqueOrThrow({ where: { id: product.id } })
    expect(fresh.status).toBe('ACTIVE') // 沒被封存也沒被刪
    expect(await db.productVariant.count({ where: { id: variants[0].id } })).toBe(1)
    expect(deleteProductImageDirMock).not.toHaveBeenCalled()
  })

  it.each(IDENTITIES)('$label 取消不了訂單（庫存預扣也不會被釋放）', async ({ user }) => {
    const { order, variant } = await createTestOrder({ qty: 2 })
    useIdentity(user)

    await expect(ordersActions.adminCancelOrder(order.id)).rejects.toThrow('FORBIDDEN')

    const fresh = await db.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { payments: true, reservations: true },
    })
    expect(fresh.status).toBe('PENDING_PAYMENT')
    expect(fresh.cancelledAt).toBeNull()
    expect(fresh.payments[0]?.status).toBe('PENDING')
    expect(fresh.reservations).toHaveLength(1)

    const freshVariant = await db.productVariant.findUniqueOrThrow({ where: { id: variant.id } })
    expect(freshVariant.reservedStock).toBe(2)
  })

  it.each(IDENTITIES)('$label 停用不了折扣碼', async ({ user }) => {
    // 折扣碼沒有刪除功能，停用（toggleCoupon）就是這裡最具破壞性的動作
    const coupon = await createTestCoupon({ isActive: true })
    useIdentity(user)

    await expect(couponsActions.toggleCoupon(coupon.id, false)).rejects.toThrow('FORBIDDEN')

    const fresh = await db.coupon.findUniqueOrThrow({ where: { id: coupon.id } })
    expect(fresh.isActive).toBe(true)
  })

  it.each(IDENTITIES)('$label 刪不掉分類', async ({ user }) => {
    const category = await db.category.create({ data: { slug: 'idor-cat', name: '睡衣' } })
    useIdentity(user)

    await expect(taxonomyActions.deleteCategory(category.id)).rejects.toThrow('FORBIDDEN')

    expect(await db.category.findUnique({ where: { id: category.id } })).not.toBeNull()
  })
})

describe('掃描清單的完整性（meta）', () => {
  it('每個 actions 檔的每一個 export 都在 ADMIN_ACTIONS 表格裡', async () => {
    const exported: string[] = []
    for (const [namespace, actions] of Object.entries(ACTION_MODULES)) {
      for (const [key, value] of Object.entries(actions)) {
        if (typeof value === 'function') exported.push(`${namespace}.${key}`)
      }
    }

    const covered = new Set(ADMIN_ACTIONS.map((a) => a.name))

    // 新增了 action 卻沒補權限測試 → 這裡會列出來
    expect(exported.filter((name) => !covered.has(name))).toEqual([])
    // 反向：表格裡有已經被刪掉／改名的 action
    expect([...covered].filter((name) => !exported.includes(name))).toEqual([])
    // 名稱不能重複，否則 Set 會讓漏測的那支蒙混過關
    expect(new Set(ADMIN_ACTIONS.map((a) => a.name)).size).toBe(ADMIN_ACTIONS.length)
  })

  it('每支 action 都真的被呼叫到（表格不能有假的 run）', async () => {
    // run() 一定要回 Promise，否則 rejects 斷言會靜靜通過
    for (const action of ADMIN_ACTIONS) {
      mockAuthUser(null)
      const result = action.run()
      expect(result, `${action.name} 的 run() 沒有回傳 Promise`).toBeInstanceOf(Promise)
      await expect(result).rejects.toThrow('FORBIDDEN')
    }
  })
})
