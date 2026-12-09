/**
 * 只新增／更新 JSON 裡的那幾件商品，其他商品一律不動。
 *
 * 與 `prisma/seed.ts --catalog-only` 的差別：seed 以整份蝦皮匯出檔為準，會把所有商品的價格、庫存
 * 蓋回匯出當下的數字，並刪掉匯出檔裡沒有的商品 —— 只想上幾件新品時不能用它。
 * 這支寫入的欄位與 seed 的 seedProducts 相同（名稱、描述、價格、庫存、預購、商品圖、分類），
 * 改其中一邊時另一邊也要跟著改。
 *
 * 另外：這幾件的 publishedAt 設成現在（依 JSON 的順序，第一件最新），讓它們排在「最新上架」最前面。
 *
 * 只依賴 @prisma/client，正式站可以直接掛進 worker 容器跑，不必等 CI 重建 image：
 *   scp scripts/upsert-products.ts prisma/seed-data/pack-….json sagon-root:/srv/sagon/seed-data/
 *   ssh sagon-root 'cd /srv/sagon && docker compose -f docker-compose.prod.yml run --rm --no-deps \
 *     -v /srv/sagon/seed-data:/app/import:ro worker npx tsx import/upsert-products.ts import/pack-….json --dry-run'
 *
 * 用法：npx tsx scripts/upsert-products.ts <商品 JSON> [--dry-run]
 * JSON 的格式就是 scripts/import-shopee.ts 的 ShopeeExport（products 只放要更新的那幾件）。
 */

import { readFile } from 'node:fs/promises'
import { PrismaClient, type Prisma } from '@prisma/client'

/** 與 prisma/seed.ts 相同 */
const PRODUCT_SOURCE_PREFIX = 'shopee-'
const CATEGORY_SOURCE_PREFIX = 'shopee-cat-'
const SHOPEE_IMAGE_PREFIX = '/uploads/shopee/'

// 型別照抄 import-shopee.ts 的 ShopeeExport —— 不 import 它，容器裡沒有 scripts/
type Image = { url: string; width: number; height: number }
type Variant = {
  sourceId: string
  name: string
  options: Record<string, string>
  price: number
  stock: number
  preorder: boolean
}
type Product = {
  sourceId: string
  sourceUrl: string
  name: string
  brandName: string | null
  categoryKey: string
  status: 'ACTIVE' | 'ARCHIVED'
  summary: string
  descriptionHtml: string
  images: Image[]
  variants: Variant[]
}

const db = new PrismaClient()

function slugify(input: string): string {
  return input
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[\s/\\｜|]+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
}

function takeChars(input: string, max: number): string {
  return Array.from(input).slice(0, max).join('')
}

async function main() {
  const file = process.argv[2]
  const dryRun = process.argv.includes('--dry-run')
  if (!file || file.startsWith('--')) {
    console.error('用法：npx tsx scripts/upsert-products.ts <商品 JSON> [--dry-run]')
    process.exit(1)
  }
  const data = JSON.parse(await readFile(file, 'utf8')) as { products: Product[] }
  const products = data.products
  if (!Array.isArray(products) || products.length === 0) throw new Error(`${file} 裡沒有商品`)

  console.log(`\n=== ${dryRun ? '試跑（不寫入）' : '寫入'}：${products.length} 件 ===\n`)

  // 先把所有前置條件檢查完，任何一件有問題就整批不寫
  const brands = new Map<string, string>()
  const categories = new Map<string, string>()
  for (const p of products) {
    if (p.variants.length === 0) throw new Error(`${p.name}：沒有規格`)
    if (p.images.length === 0) throw new Error(`${p.name}：沒有商品圖`)
    if (p.brandName && !brands.has(p.brandName)) {
      const brand = await db.brand.findFirst({ where: { name: p.brandName }, select: { id: true } })
      if (!brand) throw new Error(`${p.name}：資料庫裡沒有品牌「${p.brandName}」，請先在後台建立`)
      brands.set(p.brandName, brand.id)
    }
    if (!categories.has(p.categoryKey)) {
      const cat = await db.category.findUnique({
        where: { sourceId: `${CATEGORY_SOURCE_PREFIX}${p.categoryKey}` },
        select: { id: true },
      })
      if (!cat) throw new Error(`${p.name}：資料庫裡沒有分類「${p.categoryKey}」`)
      categories.set(p.categoryKey, cat.id)
    }
  }

  const now = Date.now()
  for (const [index, p] of products.entries()) {
    const sourceId = `${PRODUCT_SOURCE_PREFIX}${p.sourceId}`
    const existing = await db.product.findUnique({
      where: { sourceId },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        images: { select: { url: true } },
        variants: { select: { sku: true, name: true, price: true, stock: true, reservedStock: true, preorderEnabled: true, isActive: true } },
      },
    })

    const fields = {
      name: p.name,
      summary: p.summary || null,
      descriptionHtml: p.descriptionHtml || null,
      brandId: p.brandName ? (brands.get(p.brandName) ?? null) : null,
      basePrice: Math.min(...p.variants.map((v) => v.price)),
      compareAtPrice: null,
      sourceUrl: p.sourceUrl,
      status: p.status,
      publishedAt: new Date(now - index * 1000),
      seoTitle: p.name,
      seoDescription: takeChars(p.summary, 155) || null,
    }

    // 印出前後差異
    console.log(`${existing ? '更新' : '新增'}  ${p.name}`)
    if (existing) {
      if (existing.name !== p.name) console.log(`      名稱：${existing.name}`)
      if (existing.status !== p.status) console.log(`      狀態：${existing.status} → ${p.status}`)
      const kept = existing.images.filter((i) => !i.url.startsWith(SHOPEE_IMAGE_PREFIX)).length
      console.log(
        `      商品圖：${existing.images.length} → ${p.images.length + kept} 張` +
          (kept > 0 ? `（含後台上傳的 ${kept} 張，保留）` : ''),
      )
    } else {
      console.log(`      商品圖 ${p.images.length} 張、slug ${takeChars(slugify(p.name), 40).replace(/-+$/, '')}-${p.sourceId}`)
    }
    for (const v of p.variants) {
      const sku = `SP-${v.sourceId}`
      const old = existing?.variants.find((x) => x.sku === sku)
      const next = `NT$${v.price}／庫存 ${v.stock}${v.preorder ? '／預購' : ''}`
      const prev = old ? `NT$${old.price}／庫存 ${old.stock}${old.preorderEnabled ? '／預購' : ''}` : '（新規格）'
      console.log(`      ${sku} ${v.name}：${prev} → ${next}`)
      if (old && old.reservedStock > 0) console.log(`      ⚠️ 有未付款訂單佔住 ${old.reservedStock} 件`)
    }
    for (const old of existing?.variants ?? []) {
      if (old.isActive && !p.variants.some((v) => `SP-${v.sourceId}` === old.sku)) {
        console.log(`      停用舊規格 ${old.sku} ${old.name}`)
      }
    }
    if (dryRun) continue

    await db.$transaction(async (tx) => {
      const slugBase = takeChars(slugify(p.name), 40).replace(/-+$/, '') || 'product'
      const record = existing
        ? await tx.product.update({ where: { id: existing.id }, data: fields })
        : await tx.product.create({ data: { ...fields, sourceId, slug: `${slugBase}-${p.sourceId}` } })

      // 只換掉匯入的圖，後台自己上傳的（/uploads/products/）留著。
      // 舊圖檔不刪：舊訂單明細存的是下單當下的網址
      await tx.productImage.deleteMany({ where: { productId: record.id, url: { startsWith: SHOPEE_IMAGE_PREFIX } } })
      await tx.productImage.createMany({
        data: p.images.map((img, i) => ({
          productId: record.id,
          url: img.url,
          alt: p.name,
          width: img.width || null,
          height: img.height || null,
          sortOrder: i,
        })),
      })

      const skus: string[] = []
      for (const [i, v] of p.variants.entries()) {
        const sku = `SP-${v.sourceId}`
        skus.push(sku)
        const variant = {
          name: v.name,
          options: v.options as Prisma.InputJsonValue,
          price: v.price,
          stock: v.stock,
          preorderEnabled: v.preorder,
          isActive: true,
          sortOrder: i,
        }
        await tx.productVariant.upsert({
          where: { sku },
          update: variant,
          create: { ...variant, sku, productId: record.id },
        })
      }
      // 不在這次資料裡的規格：停用而不刪，歷史訂單與購物車可能還指著它
      await tx.productVariant.updateMany({
        where: { productId: record.id, sku: { notIn: skus } },
        data: { isActive: false },
      })

      // 換掉匯入的分類（後台另外加的分類不動）
      await tx.productCategory.deleteMany({
        where: { productId: record.id, category: { sourceId: { startsWith: CATEGORY_SOURCE_PREFIX } } },
      })
      await tx.productCategory.create({
        data: { productId: record.id, categoryId: categories.get(p.categoryKey)! },
      })
    })
  }

  console.log(dryRun ? '\n試跑完成，沒有寫入。拿掉 --dry-run 正式寫入。\n' : '\n=== 完成 ===\n')
}

main()
  .catch((err) => {
    console.error('失敗：', err instanceof Error ? err.message : err)
    process.exit(1)
  })
  .finally(() => db.$disconnect())
