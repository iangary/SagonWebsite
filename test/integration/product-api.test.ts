import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', async () => (await import('./mocks')).nextCacheMockModule())
vi.mock('next/headers', async () => (await import('./mocks')).nextHeadersMockModule())

// 圖片下載走外網，這裡只驗證「上架流程有把網址交出去、存下來的圖有建紀錄」。
// SSRF 防護本身在 src/lib/product-api/images.test.ts 測。
const { saveImagesFromUrlsMock } = vi.hoisted(() => ({ saveImagesFromUrlsMock: vi.fn() }))
vi.mock('@/lib/product-api/images', () => ({ saveImagesFromUrls: saveImagesFromUrlsMock }))

import { db } from '@/lib/db'
import { GET as listRoute, POST as createRoute } from '@/app/api/v1/products/route'
import { GET as getRoute, PATCH as patchRoute } from '@/app/api/v1/products/[id]/route'
import { POST as inventoryRoute } from '@/app/api/v1/inventory/route'
import { GET as taxonomyRoute } from '@/app/api/v1/taxonomy/route'
import { createTestProduct } from '../factories'
import { FAKE_TEST_ENV } from '../env'
import { revalidatePathMock } from './mocks'

/**
 * 商品 API（給其他 AI 上架、改庫存）。金鑰來自 test/env.ts 的 PRODUCT_API_KEYS。
 */

const KEY = FAKE_TEST_ENV.PRODUCT_API_KEYS.split(':').slice(1).join(':')
const BASE = 'http://localhost:3000'

type ReqInit = {
  method?: string
  body?: unknown
  key?: string | null
  headers?: Record<string, string>
}

function req(path: string, init: ReqInit = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...init.headers }
  if (init.key !== null) headers.authorization = `Bearer ${init.key ?? KEY}`
  let body: string | undefined
  if (typeof init.body === 'string') body = init.body
  else if (init.body !== undefined) body = JSON.stringify(init.body)
  return new Request(`${BASE}${path}`, { method: init.method ?? 'GET', headers, body })
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

type ApiBody = {
  ok: boolean
  error?: { code: string; message: string; details?: unknown }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any
}

async function json(res: Response): Promise<ApiBody> {
  return (await res.json()) as ApiBody
}

beforeEach(() => {
  vi.clearAllMocks()
  saveImagesFromUrlsMock.mockResolvedValue({ saved: [], failed: [] })
})

describe('驗證', () => {
  it.each([
    ['沒帶金鑰', { key: null }],
    ['錯的金鑰', { key: 'wrong-key-wrong-key-wrong-key-wrong' }],
  ] as const)('%s → 401', async (_label, init) => {
    const res = await listRoute(req('/api/v1/products', init))
    expect(res.status).toBe(401)
    expect((await json(res)).error?.code).toBe('unauthorized')
  })

  it('X-API-Key 標頭不接受（Caddy log 不會遮它）', async () => {
    const res = await listRoute(req('/api/v1/products', { key: null, headers: { 'x-api-key': KEY } }))
    expect(res.status).toBe(401)
  })

  it('每個端點都擋', async () => {
    const noKey: ReqInit = { key: null, method: 'POST', body: {} }
    const responses = await Promise.all([
      createRoute(req('/api/v1/products', noKey)),
      patchRoute(req('/api/v1/products/x', { ...noKey, method: 'PATCH' }), ctx('x')),
      getRoute(req('/api/v1/products/x', { key: null }), ctx('x')),
      inventoryRoute(req('/api/v1/inventory', noKey)),
      taxonomyRoute(req('/api/v1/taxonomy', { key: null })),
    ])
    expect(responses.map((r) => r.status)).toEqual([401, 401, 401, 401, 401])
  })

  it('回應不被快取', async () => {
    const res = await listRoute(req('/api/v1/products'))
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})

describe('POST /api/v1/products 上架', () => {
  const minimal = {
    name: 'API 測試睡衣',
    variants: [
      { name: '米白 / M', sku: 'API-WHITE-M', price: 1280, stock: 5 },
      { name: '米白 / L', sku: 'API-WHITE-L', price: 1380, stock: 3 },
    ],
  }

  it('建立商品與規格，預設草稿、basePrice = 最低售價、寫稽核紀錄', async () => {
    const res = await createRoute(req('/api/v1/products', { method: 'POST', body: minimal }))
    expect(res.status).toBe(201)
    const { product } = await json(res)

    expect(product.status).toBe('DRAFT')
    expect(product.publishedAt).toBeNull()
    expect(product.basePrice).toBe(1280)
    expect(product.variants.map((v: { sku: string; stock: number }) => [v.sku, v.stock])).toEqual([
      ['API-WHITE-M', 5],
      ['API-WHITE-L', 3],
    ])
    expect(product.url).toMatch(/^http:\/\/localhost:3000\/product\//)

    const log = await db.auditLog.findFirstOrThrow({
      where: { action: 'product.create', entityId: product.id },
    })
    expect(log.userId).toBeNull()
    expect(log.after).toMatchObject({ apiClient: 'test-ai' })
    expect(revalidatePathMock).toHaveBeenCalledWith('/admin/products')
  })

  it('status: ACTIVE 直接上架並記上架時間；沒給 SKU 自動產生', async () => {
    const res = await createRoute(
      req('/api/v1/products', {
        method: 'POST',
        body: { name: '直接上架', status: 'ACTIVE', variants: [{ name: '單一規格', price: 990 }] },
      }),
    )
    const { product } = await json(res)
    expect(product.status).toBe('ACTIVE')
    expect(product.publishedAt).not.toBeNull()
    expect(product.variants[0].sku).toMatch(/^SG-/)
    expect(product.variants[0].stock).toBe(0)
  })

  it('描述 HTML 寫入前就過濾掉 script 與事件屬性', async () => {
    const res = await createRoute(
      req('/api/v1/products', {
        method: 'POST',
        body: {
          name: '描述測試',
          variants: [{ name: '單一規格', price: 100 }],
          descriptionHtml:
            '<p onclick="steal()">柔軟棉質</p><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>',
        },
      }),
    )
    const { product } = await json(res)
    const saved = await db.product.findUniqueOrThrow({ where: { id: product.id } })
    expect(saved.descriptionHtml).toContain('柔軟棉質')
    expect(saved.descriptionHtml).not.toMatch(/script|onclick|onerror|alert/i)
  })

  it('不能透過 API 塞進 schema 外的欄位（reservedStock、basePrice、isActive）', async () => {
    const res = await createRoute(
      req('/api/v1/products', {
        method: 'POST',
        body: {
          name: '夾帶欄位',
          basePrice: 1,
          variants: [{ name: 'M', price: 500, stock: 2, reservedStock: 999, isActive: false }],
        },
      }),
    )
    const { product } = await json(res)
    expect(product.basePrice).toBe(500)
    expect(product.variants[0]).toMatchObject({ reservedStock: 0, isActive: true })
  })

  it('SKU 已存在 → 409，回報已建好的那一件（AI 重送不會重複上架）', async () => {
    const first = await json(await createRoute(req('/api/v1/products', { method: 'POST', body: minimal })))
    const res = await createRoute(req('/api/v1/products', { method: 'POST', body: minimal }))
    expect(res.status).toBe(409)
    const body = await json(res)
    expect(body.error?.code).toBe('conflict')
    expect(body.error?.details).toContainEqual({ sku: 'API-WHITE-M', productId: first.product.id })
    expect(await db.product.count({ where: { name: minimal.name } })).toBe(1)
  })

  it.each([
    ['沒有規格', { name: 'x', variants: [] }],
    ['售價負數', { name: 'x', variants: [{ name: 'M', price: -1 }] }],
    ['售價小數', { name: 'x', variants: [{ name: 'M', price: 10.5 }] }],
    ['規格名重複', { name: 'x', variants: [{ name: 'M', price: 1 }, { name: 'M', price: 1 }] }],
    [
      'SKU 重複',
      { name: 'x', variants: [{ name: 'M', sku: 'A', price: 1 }, { name: 'L', sku: 'A', price: 1 }] },
    ],
    ['原價不高於售價', { name: 'x', variants: [{ name: 'M', price: 500, compareAtPrice: 500 }] }],
    ['直接建成封存', { name: 'x', status: 'ARCHIVED', variants: [{ name: 'M', price: 1 }] }],
    ['圖片不是 http(s)', { name: 'x', variants: [{ name: 'M', price: 1 }], images: ['file:///etc/passwd'] }],
    [
      '圖片太多',
      { name: 'x', variants: [{ name: 'M', price: 1 }], images: Array(11).fill('https://a.com/a.jpg') },
    ],
  ])('%s → 400，什麼都不建', async (_label, body) => {
    const res = await createRoute(req('/api/v1/products', { method: 'POST', body }))
    expect(res.status).toBe(400)
    expect((await json(res)).error?.code).toBe('invalid_request')
    expect(await db.product.count()).toBe(0)
  })

  it('不是 JSON → 400', async () => {
    const res = await createRoute(req('/api/v1/products', { method: 'POST', body: '{not json' }))
    expect(res.status).toBe(400)
  })

  it('body 超過 1 MB → 400（邊讀邊算，不信任 Content-Length）', async () => {
    const huge = JSON.stringify({ name: 'x'.repeat(1024 * 1024 + 10), variants: [] })
    const res = await createRoute(req('/api/v1/products', { method: 'POST', body: huge }))
    expect(res.status).toBe(400)
    expect((await json(res)).error?.message).toContain('KB')
  })

  it('品牌／分類用 slug 或名稱指定；找不到的列出來並回 400', async () => {
    await db.brand.create({ data: { slug: 'lunaluz', name: 'LUNALUZ' } })
    await db.category.create({ data: { slug: 'pajamas', name: '睡衣' } })

    const ok = await createRoute(
      req('/api/v1/products', {
        method: 'POST',
        body: { ...minimal, brand: 'LUNALUZ', categories: ['pajamas', '睡衣'] },
      }),
    )
    const { product } = await json(ok)
    expect(product.brand).toEqual({ slug: 'lunaluz', name: 'LUNALUZ' })
    expect(product.categories).toEqual([{ slug: 'pajamas', name: '睡衣' }])

    const bad = await createRoute(
      req('/api/v1/products', {
        method: 'POST',
        body: { name: 'y', variants: [{ name: 'M', price: 1 }], categories: ['不存在'] },
      }),
    )
    expect(bad.status).toBe(400)
    expect((await json(bad)).error?.details).toEqual(['category: 不存在'])
  })

  it('圖片：存成功的建紀錄（依序、第一張是主圖），失敗的回報網址', async () => {
    saveImagesFromUrlsMock.mockImplementation(async (productId: string) => ({
      saved: [
        { url: `/uploads/products/${productId}/a.webp`, width: 800, height: 1000, bytes: 1 },
        { url: `/uploads/products/${productId}/b.webp`, width: 800, height: 1000, bytes: 1 },
      ],
      failed: [{ filename: 'https://cdn.example.com/c.jpg', reason: 'HTTP 404' }],
    }))
    const urls = [
      'https://cdn.example.com/a.jpg',
      'https://cdn.example.com/b.jpg',
      'https://cdn.example.com/c.jpg',
    ]
    const res = await createRoute(
      req('/api/v1/products', { method: 'POST', body: { ...minimal, images: urls } }),
    )
    const body = await json(res)

    expect(saveImagesFromUrlsMock).toHaveBeenCalledWith(body.product.id, urls)
    expect(body.product.images.map((i: { url: string }) => i.url)).toEqual([
      `http://localhost:3000/uploads/products/${body.product.id}/a.webp`,
      `http://localhost:3000/uploads/products/${body.product.id}/b.webp`,
    ])
    expect(body.imageFailures).toEqual([{ filename: 'https://cdn.example.com/c.jpg', reason: 'HTTP 404' }])
  })
})

describe('GET /api/v1/products 查詢', () => {
  it('用 SKU 或名稱找；回傳可售數量 = 庫存 − 佔用', async () => {
    const { product, variants } = await createTestProduct({
      name: '格紋長袖睡衣',
      stock: 10,
      reservedStock: 3,
    })
    await createTestProduct({ name: '別的商品' })

    const bySku = await json(await listRoute(req(`/api/v1/products?sku=${variants[0].sku}`)))
    expect(bySku.products.map((p: { id: string }) => p.id)).toEqual([product.id])
    expect(bySku.products[0].variants[0]).toMatchObject({ stock: 10, reservedStock: 3, available: 7 })

    const byName = await json(await listRoute(req(`/api/v1/products?q=${encodeURIComponent('格紋')}`)))
    expect(byName.products.map((p: { id: string }) => p.id)).toEqual([product.id])
  })

  it('分頁：nextCursor 接著拿，不重複不漏', async () => {
    for (let i = 0; i < 5; i++) await createTestProduct()
    const page1 = await json(await listRoute(req('/api/v1/products?limit=3')))
    const page2 = await json(
      await listRoute(req(`/api/v1/products?limit=3&cursor=${page1.nextCursor}`)),
    )
    expect(page1.products).toHaveLength(3)
    expect(page2.products).toHaveLength(2)
    expect(page2.nextCursor).toBeNull()
    const ids = [...page1.products, ...page2.products].map((p: { id: string }) => p.id)
    expect(new Set(ids).size).toBe(5)
  })

  it('limit 超過 100 → 400', async () => {
    expect((await listRoute(req('/api/v1/products?limit=1000'))).status).toBe(400)
  })

  it('GET /api/v1/products/:id 也接受 slug；找不到 404', async () => {
    const { product } = await createTestProduct()
    expect((await json(await getRoute(req('/x'), ctx(product.slug)))).product.id).toBe(product.id)
    expect((await getRoute(req('/x'), ctx('nope'))).status).toBe(404)
  })
})

describe('PATCH /api/v1/products/:id', () => {
  it('草稿改上架：第一次才記 publishedAt', async () => {
    const { product } = await createTestProduct({ status: 'DRAFT' })
    const res = await patchRoute(
      req('/x', { method: 'PATCH', body: { status: 'ACTIVE' } }),
      ctx(product.id),
    )
    const { product: updated } = await json(res)
    expect(updated.status).toBe('ACTIVE')
    expect(updated.publishedAt).not.toBeNull()

    const again = await json(
      await patchRoute(req('/x', { method: 'PATCH', body: { summary: '改文案' } }), ctx(product.id)),
    )
    expect(again.product.publishedAt).toBe(updated.publishedAt)
  })

  it('空 body → 400；改不了價格與庫存', async () => {
    const { product, variants } = await createTestProduct({ stock: 5 })
    expect((await patchRoute(req('/x', { method: 'PATCH', body: {} }), ctx(product.id))).status).toBe(400)
    await patchRoute(
      req('/x', { method: 'PATCH', body: { name: 'n', basePrice: 1, stock: 999 } }),
      ctx(product.id),
    )
    const after = await db.productVariant.findUniqueOrThrow({ where: { id: variants[0].id } })
    expect(after.stock).toBe(5)
  })
})

describe('POST /api/v1/inventory 改庫存', () => {
  it('設定與增減混用，回傳前後數字並寫稽核紀錄', async () => {
    const a = await createTestProduct({ stock: 10 })
    const b = await createTestProduct({ stock: 4 })
    const res = await inventoryRoute(
      req('/api/v1/inventory', {
        method: 'POST',
        body: {
          items: [
            { sku: a.variants[0].sku, stock: 25 },
            { sku: b.variants[0].sku, adjust: -3 },
          ],
        },
      }),
    )
    expect(res.status).toBe(200)
    const { items } = await json(res)
    expect(
      items.map((i: { previousStock: number; stock: number }) => [i.previousStock, i.stock]),
    ).toEqual([
      [10, 25],
      [4, 1],
    ])
    expect((await db.productVariant.findUniqueOrThrow({ where: { id: b.variants[0].id } })).stock).toBe(1)
    expect(await db.auditLog.count({ where: { action: 'variant.stock' } })).toBe(2)
  })

  it('有一筆不行就整批不寫（低於未付款訂單佔用、找不到 SKU）', async () => {
    const a = await createTestProduct({ stock: 10 })
    const b = await createTestProduct({ stock: 10, reservedStock: 4 })
    const res = await inventoryRoute(
      req('/api/v1/inventory', {
        method: 'POST',
        body: {
          items: [
            { sku: a.variants[0].sku, stock: 50 },
            { sku: b.variants[0].sku, stock: 3 },
            { sku: 'NO-SUCH-SKU', adjust: 1 },
          ],
        },
      }),
    )
    expect(res.status).toBe(409)
    const body = await json(res)
    expect(body.error?.code).toBe('stock_conflict')
    expect(body.error?.details).toEqual([
      expect.objectContaining({ sku: b.variants[0].sku, reason: 'below_reserved' }),
      expect.objectContaining({ sku: 'NO-SUCH-SKU', reason: 'not_found' }),
    ])
    expect((await db.productVariant.findUniqueOrThrow({ where: { id: a.variants[0].id } })).stock).toBe(10)
  })

  it('扣到負數 → 拒絕', async () => {
    const a = await createTestProduct({ stock: 2 })
    const res = await inventoryRoute(
      req('/api/v1/inventory', {
        method: 'POST',
        body: { items: [{ sku: a.variants[0].sku, adjust: -5 }] },
      }),
    )
    expect(res.status).toBe(409)
  })

  it.each([
    ['stock 與 adjust 都給', { items: [{ sku: 'A', stock: 1, adjust: 1 }] }],
    ['都沒給', { items: [{ sku: 'A' }] }],
    ['負的 stock', { items: [{ sku: 'A', stock: -1 }] }],
    ['SKU 重複', { items: [{ sku: 'A', stock: 1 }, { sku: 'A', stock: 2 }] }],
    ['空陣列', { items: [] }],
  ])('%s → 400', async (_label, body) => {
    expect((await inventoryRoute(req('/api/v1/inventory', { method: 'POST', body }))).status).toBe(400)
  })

  it('併發增減不會互相蓋掉（列鎖）', async () => {
    const a = await createTestProduct({ stock: 100 })
    const sku = a.variants[0].sku
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        inventoryRoute(
          req('/api/v1/inventory', { method: 'POST', body: { items: [{ sku, adjust: -3 }] } }),
        ),
      ),
    )
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200))
    expect((await db.productVariant.findUniqueOrThrow({ where: { id: a.variants[0].id } })).stock).toBe(70)
  })
})

describe('GET /api/v1/taxonomy', () => {
  it('列出品牌與分類（含父分類 slug）', async () => {
    const parent = await db.category.create({ data: { slug: 'sleepwear', name: '睡衣' } })
    await db.category.create({ data: { slug: 'long', name: '長袖', parentId: parent.id } })
    await db.brand.create({ data: { slug: 'b', name: 'B' } })
    const body = await json(await taxonomyRoute(req('/api/v1/taxonomy')))
    expect(body.brands).toEqual([{ slug: 'b', name: 'B' }])
    expect(body.categories).toContainEqual(
      expect.objectContaining({ slug: 'long', parentSlug: 'sleepwear' }),
    )
  })
})
