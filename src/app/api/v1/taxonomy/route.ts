import { db } from '@/lib/db'
import { authenticate, apiOk } from '@/lib/product-api/http'

export const dynamic = 'force-dynamic'

/** GET /api/v1/taxonomy  上架時 brand / categories 可以填的值 */
export async function GET(req: Request) {
  const auth = await authenticate(req)
  if ('response' in auth) return auth.response

  const [brands, categories] = await Promise.all([
    db.brand.findMany({ orderBy: { sortOrder: 'asc' }, select: { slug: true, name: true } }),
    db.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { slug: true, name: true, nameEn: true, parent: { select: { slug: true } } },
    }),
  ])

  return apiOk({
    brands,
    categories: categories.map(({ parent, ...c }) => ({ ...c, parentSlug: parent?.slug ?? null })),
  })
}
