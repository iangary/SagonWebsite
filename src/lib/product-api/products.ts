import 'server-only'
import { revalidatePath } from 'next/cache'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { db } from '@/lib/db'
import { env } from '@/lib/env'
import { audit } from '@/lib/audit'
import { uniqueSku, uniqueSlug } from '@/lib/catalog/slug'
import { normalizeDescriptionHtml } from '@/lib/catalog/description'
import { MAX_FILES_PER_UPLOAD, type UploadFailure } from '@/lib/uploads'
import { saveImagesFromUrls } from './images'

/**
 * 商品 API 的上架、查詢、修改。
 *
 * 規則跟後台（src/app/admin/products/actions.ts）一致：
 *  - basePrice = 最低的啟用規格售價；
 *  - 原價（compareAtPrice）要高於售價，否則直接擋，不靜靜丟掉；
 *  - 第一次變成 ACTIVE 才記 publishedAt；
 *  - 每個動作都寫稽核紀錄，userId 為 null、呼叫端名稱放 after.apiClient。
 */

// ---------------------------------------------------------------------------
// 輸出格式
// ---------------------------------------------------------------------------

const productInclude = {
  brand: { select: { slug: true, name: true } },
  categories: { select: { category: { select: { slug: true, name: true } } } },
  images: { orderBy: { sortOrder: 'asc' }, select: { url: true, width: true, height: true } },
  variants: {
    orderBy: { sortOrder: 'asc' },
    select: {
      id: true,
      sku: true,
      name: true,
      options: true,
      price: true,
      compareAtPrice: true,
      stock: true,
      reservedStock: true,
      isActive: true,
      preorderEnabled: true,
      weightGram: true,
    },
  },
} satisfies Prisma.ProductInclude

type ProductWithRelations = Prisma.ProductGetPayload<{ include: typeof productInclude }>

function absoluteUrl(url: string): string {
  return url.startsWith('/') ? new URL(url, env.APP_URL).toString() : url
}

export function serializeProduct(p: ProductWithRelations) {
  return {
    id: p.id,
    slug: p.slug,
    url: absoluteUrl(`/product/${encodeURIComponent(p.slug)}`),
    adminUrl: absoluteUrl(`/admin/products/${p.id}`),
    name: p.name,
    nameEn: p.nameEn,
    status: p.status,
    summary: p.summary,
    basePrice: p.basePrice,
    compareAtPrice: p.compareAtPrice,
    brand: p.brand,
    categories: p.categories.map((c) => c.category),
    images: p.images.map((i) => ({ ...i, url: absoluteUrl(i.url) })),
    variants: p.variants.map((v) => ({
      ...v,
      /** 現在還能賣幾件 = 庫存 − 未付款訂單佔住的 */
      available: Math.max(0, v.stock - v.reservedStock),
    })),
    publishedAt: p.publishedAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
}

export type ApiProduct = ReturnType<typeof serializeProduct>

/** 前台商品頁與後台列表的快取失效（內部路徑帶語系，理由見 admin/products/actions.ts） */
export function revalidateProductPages(slugs: string[]): void {
  revalidatePath('/admin/products')
  for (const slug of new Set(slugs)) {
    revalidatePath(`/zh-TW/product/${slug}`)
    revalidatePath(`/en/product/${slug}`)
  }
}

// ---------------------------------------------------------------------------
// 查詢
// ---------------------------------------------------------------------------

export const listQuerySchema = z.object({
  /** 名稱模糊搜尋，或完全符合的 SKU / slug */
  q: z.string().trim().max(100).optional(),
  sku: z.string().trim().max(64).optional(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** 上一頁回傳的 nextCursor */
  cursor: z.string().max(64).optional(),
})

export async function listProducts(query: z.infer<typeof listQuerySchema>) {
  const where: Prisma.ProductWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.sku ? { variants: { some: { sku: query.sku } } } : {}),
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q, mode: 'insensitive' } },
            { nameEn: { contains: query.q, mode: 'insensitive' } },
            { slug: query.q },
            { variants: { some: { sku: query.q } } },
          ],
        }
      : {}),
  }

  const rows = await db.product.findMany({
    where,
    include: productInclude,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  })

  const hasMore = rows.length > query.limit
  const page = hasMore ? rows.slice(0, query.limit) : rows
  return {
    products: page.map(serializeProduct),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  }
}

/** 用 id 或 slug 找一件商品 */
export async function getProduct(idOrSlug: string): Promise<ApiProduct | null> {
  const product = await db.product.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: productInclude,
  })
  return product ? serializeProduct(product) : null
}

// ---------------------------------------------------------------------------
// 上架
// ---------------------------------------------------------------------------

const price = z.number().int().min(0).max(9_999_999)

const variantInputSchema = z
  .object({
    /** 規格名，例如「米白 / M」 */
    name: z.string().trim().min(1).max(60),
    /** 不給就自動產生 SG-XXXXXX */
    sku: z.string().trim().min(1).max(64).optional(),
    price,
    compareAtPrice: price.nullable().optional(),
    stock: z.number().int().min(0).max(999_999).default(0),
    /** 結構化選項，例如 { "顏色": "米白", "尺寸": "M" }；不給就用 { "規格": name } */
    options: z.record(z.string().max(30), z.string().max(60)).optional(),
    weightGram: z.number().int().min(1).max(100_000).optional(),
    preorderEnabled: z.boolean().optional(),
  })
  .refine((v) => v.compareAtPrice == null || v.compareAtPrice > v.price, {
    message: '原價要高於售價才會顯示刪除線',
    path: ['compareAtPrice'],
  })

export const createProductSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    nameEn: z.string().trim().max(200).optional(),
    summary: z.string().trim().max(500).optional(),
    /** 前台算繪時會再過一次 sanitize（lib/catalog/description.ts） */
    descriptionHtml: z.string().trim().max(100_000).optional(),
    /** 預設 DRAFT：先建好、讓人在後台確認過再上架。要直接上架就給 ACTIVE */
    status: z.enum(['DRAFT', 'ACTIVE']).default('DRAFT'),
    /** 品牌 slug 或名稱（GET /api/v1/taxonomy 查得到） */
    brand: z.string().trim().max(100).optional(),
    /** 分類 slug 或名稱 */
    categories: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    /** 商品層級的原價（列表頁刪除線），要高於最低售價 */
    compareAtPrice: price.nullable().optional(),
    seoTitle: z.string().trim().max(200).optional(),
    seoDescription: z.string().trim().max(300).optional(),
    variants: z.array(variantInputSchema).min(1).max(50),
    /** 圖片網址，第一張是主圖 */
    images: z.array(z.url({ protocol: /^https?$/ })).max(MAX_FILES_PER_UPLOAD).optional(),
  })
  .superRefine((data, ctx) => {
    const names = new Set<string>()
    const skus = new Set<string>()
    data.variants.forEach((v, i) => {
      if (names.has(v.name)) {
        ctx.addIssue({ code: 'custom', message: `規格名稱「${v.name}」重複`, path: ['variants', i, 'name'] })
      }
      names.add(v.name)
      if (v.sku) {
        if (skus.has(v.sku)) {
          ctx.addIssue({ code: 'custom', message: `SKU「${v.sku}」重複`, path: ['variants', i, 'sku'] })
        }
        skus.add(v.sku)
      }
    })
    if (data.compareAtPrice != null) {
      const minPrice = Math.min(...data.variants.map((v) => v.price))
      if (data.compareAtPrice <= minPrice) {
        ctx.addIssue({
          code: 'custom',
          message: `原價要高於售價 ${minPrice} 才會顯示刪除線`,
          path: ['compareAtPrice'],
        })
      }
    }
  })

export type CreateProductInput = z.infer<typeof createProductSchema>

export type CreateResult =
  | { kind: 'created'; product: ApiProduct; imageFailures: UploadFailure[] }
  | { kind: 'invalid'; message: string; details: unknown }
  | { kind: 'sku_taken'; existing: { sku: string; productId: string }[] }

async function resolveTaxonomy(input: CreateProductInput) {
  const unknown: string[] = []

  let brandId: string | null = null
  if (input.brand) {
    const brand = await db.brand.findFirst({
      where: { OR: [{ slug: input.brand }, { name: input.brand }] },
      select: { id: true },
    })
    if (brand) brandId = brand.id
    else unknown.push(`brand: ${input.brand}`)
  }

  const categoryIds: string[] = []
  for (const ref of new Set(input.categories ?? [])) {
    const category = await db.category.findFirst({
      where: { OR: [{ slug: ref }, { name: ref }] },
      select: { id: true },
    })
    if (category) categoryIds.push(category.id)
    else unknown.push(`category: ${ref}`)
  }

  return { brandId, categoryIds: [...new Set(categoryIds)], unknown }
}

/**
 * 描述 HTML 寫入前就先過允許清單（與前台算繪同一個 normalizeDescriptionHtml）。
 * 前台與後台預覽本來就會再 sanitize 一次，但 Pinkoi 匯出等腳本讀的是資料庫原文 ——
 * 呼叫這支 API 的 AI 可能被它讀到的網頁內容誘導（prompt injection）塞進 <script>，
 * 不該讓那種內容進資料庫。後台表單不走這裡，維持存原文的既有行為。
 */
function cleanDescription(html: string | null | undefined): string | null {
  return html ? normalizeDescriptionHtml(html) || null : null
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

export async function createProductFromApi(
  input: CreateProductInput,
  client: string,
): Promise<CreateResult> {
  const { brandId, categoryIds, unknown } = await resolveTaxonomy(input)
  if (unknown.length > 0) {
    return {
      kind: 'invalid',
      message: '找不到這些品牌／分類，請先用 GET /api/v1/taxonomy 查可用的值',
      details: unknown,
    }
  }

  // 同一件商品重送（AI 重試、逾時後再打一次）時 SKU 會撞，回 409 並告訴它已經建好的那一件
  const givenSkus = input.variants.flatMap((v) => (v.sku ? [v.sku] : []))
  if (givenSkus.length > 0) {
    const taken = await db.productVariant.findMany({
      where: { sku: { in: givenSkus } },
      select: { sku: true, productId: true },
    })
    if (taken.length > 0) return { kind: 'sku_taken', existing: taken }
  }

  const variants = []
  for (const [index, v] of input.variants.entries()) {
    variants.push({
      sku: v.sku ?? (await uniqueSku()),
      name: v.name,
      options: v.options ?? { 規格: v.name },
      price: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      stock: v.stock,
      ...(v.weightGram ? { weightGram: v.weightGram } : {}),
      preorderEnabled: v.preorderEnabled ?? false,
      sortOrder: index,
    })
  }

  const slug = await uniqueSlug('product', input.name, 'product')

  let productId: string
  try {
    const product = await db.product.create({
      data: {
        slug,
        name: input.name,
        nameEn: input.nameEn || null,
        summary: input.summary || null,
        descriptionHtml: cleanDescription(input.descriptionHtml),
        brandId,
        status: input.status,
        basePrice: Math.min(...variants.map((v) => v.price)),
        compareAtPrice: input.compareAtPrice ?? null,
        publishedAt: input.status === 'ACTIVE' ? new Date() : null,
        seoTitle: input.seoTitle || input.name,
        seoDescription: input.seoDescription || input.summary?.slice(0, 155) || null,
        variants: { create: variants },
        ...(categoryIds.length > 0
          ? { categories: { create: categoryIds.map((categoryId) => ({ categoryId })) } }
          : {}),
      },
      select: { id: true },
    })
    productId = product.id
  } catch (error) {
    // 檢查完到寫入之間被別的請求搶走 SKU
    if (isUniqueViolation(error)) {
      const taken = await db.productVariant.findMany({
        where: { sku: { in: variants.map((v) => v.sku) } },
        select: { sku: true, productId: true },
      })
      return { kind: 'sku_taken', existing: taken }
    }
    throw error
  }

  let imageFailures: UploadFailure[] = []
  if (input.images && input.images.length > 0) {
    const { saved, failed } = await saveImagesFromUrls(productId, input.images)
    imageFailures = failed
    if (saved.length > 0) {
      await db.productImage.createMany({
        data: saved.map((image, i) => ({
          productId,
          url: image.url,
          alt: input.name,
          width: image.width,
          height: image.height,
          sortOrder: i,
        })),
      })
    }
  }

  await audit({
    userId: null,
    action: 'product.create',
    entity: 'Product',
    entityId: productId,
    after: {
      apiClient: client,
      name: input.name,
      slug,
      status: input.status,
      skus: variants.map((v) => v.sku),
      imageCount: (input.images?.length ?? 0) - imageFailures.length,
    },
  })

  revalidateProductPages([slug])

  const product = await getProduct(productId)
  return { kind: 'created', product: product!, imageFailures }
}

// ---------------------------------------------------------------------------
// 修改商品資料（上下架、文案）
// ---------------------------------------------------------------------------

export const updateProductSchema = z
  .object({
    status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    nameEn: z.string().trim().max(200).nullable().optional(),
    summary: z.string().trim().max(500).nullable().optional(),
    descriptionHtml: z.string().trim().max(100_000).nullable().optional(),
    seoTitle: z.string().trim().max(200).nullable().optional(),
    seoDescription: z.string().trim().max(300).nullable().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: '至少要給一個要改的欄位',
  })

export async function updateProductFromApi(
  idOrSlug: string,
  input: z.infer<typeof updateProductSchema>,
  client: string,
): Promise<ApiProduct | null> {
  const before = await db.product.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: { id: true, slug: true, name: true, status: true, publishedAt: true, summary: true },
  })
  if (!before) return null

  // 空字串一律存成 null，跟後台表單一致
  const nullable = (v: string | null | undefined) => (v === undefined ? undefined : v || null)

  await db.product.update({
    where: { id: before.id },
    data: {
      status: input.status,
      name: input.name,
      nameEn: nullable(input.nameEn),
      summary: nullable(input.summary),
      descriptionHtml:
        input.descriptionHtml === undefined ? undefined : cleanDescription(input.descriptionHtml),
      seoTitle: nullable(input.seoTitle),
      seoDescription: nullable(input.seoDescription),
      // 第一次上架才記時間，否則改個字就會跳到「最新上架」第一位
      ...(input.status === 'ACTIVE' && !before.publishedAt ? { publishedAt: new Date() } : {}),
    },
  })

  await audit({
    userId: null,
    action: 'product.update',
    entity: 'Product',
    entityId: before.id,
    before: { name: before.name, status: before.status, summary: before.summary },
    after: {
      apiClient: client,
      ...input,
      // 描述可以到十萬字，只記長度
      descriptionHtml: undefined,
      descriptionLength: input.descriptionHtml?.length,
    },
  })

  revalidateProductPages([before.slug])
  return getProduct(before.id)
}
