/**
 * 把既有商品名稱裡的現貨字樣拿掉（【現貨】【最後現貨】【現貨，送髮圈】｜現貨｜…）——
 * 官網上沒標預購的就是現貨，不必寫。
 *
 * 之後從蝦皮匯入的名稱已由 import-shopee.ts 的 stripInStockTag 處理，這支只清已經在資料庫裡的。
 * 規則與 stripInStockTag 相同 —— 這裡照抄而不 import，因為正式站容器裡沒有 scripts/。
 *
 * 只動 products.name、products.seoTitle，以及商品圖與描述圖的 alt（匯入時用商品名填的）。
 * 描述文字本身不動。
 * 訂單明細的 productName 是下單當下的快照，不改。
 * 網址（slug）不變，舊連結照樣能開。
 *
 * 預設只列出會改哪些，加 --apply 才寫入。正式站掛進 worker 容器跑：
 *   scp scripts/strip-instock-tag.ts sagon-root:/srv/sagon/seed-data/
 *   ssh sagon-root 'cd /srv/sagon && docker compose -f docker-compose.prod.yml run --rm --no-deps \
 *     -v /srv/sagon/seed-data:/app/import:ro worker npx tsx import/strip-instock-tag.ts'
 *   （確認清單沒問題，再加 --apply 跑一次）
 *
 * 用法：npx tsx scripts/strip-instock-tag.ts [--apply]
 */

import { PrismaClient } from '@prisma/client'

function stripInStockTag(name: string): string {
  return (
    name
      // 【…】裡逗號／｜分開的每一段，含「現貨」或「已斷貨」的拿掉；整個括號都空了就連括號一起拿掉。
      // 蝦皮標題常打錯成「【現貨】】」，多的單邊括號跟著整段一起處理
      .replace(/【([^】]*)】+/g, (whole, inner: string) => {
        if (!/現貨/.test(inner)) return whole
        const kept = inner
          .split(/[，,｜|]/)
          .map((s) => s.trim())
          .filter((s) => s && !/現貨|已斷貨/.test(s))
        return kept.length > 0 ? `【${kept.join('｜')}】` : ' '
      })
      // 不在括號裡的「｜現貨｜」「現貨｜…」
      .replace(/[｜|]\s*現貨\s*(?=[｜|])/g, '')
      .replace(/^\s*現貨\s*[｜|]/, '')
      .replace(/[ \t　]+/g, ' ')
      .trim()
  )
}

const db = new PrismaClient()

async function main() {
  const apply = process.argv.includes('--apply')

  const products = await db.product.findMany({
    where: {
      OR: [{ name: { contains: '現貨' } }, { seoTitle: { contains: '現貨' } }],
    },
    select: { id: true, name: true, seoTitle: true },
    orderBy: { createdAt: 'asc' },
  })

  const changes = products
    .map((p) => {
      const name = stripInStockTag(p.name)
      const seoTitle = p.seoTitle === null ? null : stripInStockTag(p.seoTitle)
      return { ...p, newName: name, newSeoTitle: seoTitle }
    })
    // 名稱只剩【現貨】的話清完是空字串，留著原名不動
    .filter((c) => c.newName !== '' && (c.newName !== c.name || c.newSeoTitle !== c.seoTitle))

  for (const c of changes) {
    console.log(`${c.name}\n  → ${c.newName}`)
    if (c.newSeoTitle !== c.seoTitle) console.log(`  SEO 標題 → ${c.newSeoTitle}`)
  }

  // 名稱有「現貨」但不是【現貨】標籤的（例如「現貨｜JO'S LOUNGE」），規則不碰，列出來讓人自己看
  const untouched = products.filter((p) => !changes.some((c) => c.id === p.id))
  if (untouched.length > 0) {
    console.log(`\n名稱裡有「現貨」但不在規則內、沒有改的 ${untouched.length} 件：`)
    for (const p of untouched) console.log(`  ${p.name}`)
  }

  // 商品圖的 alt 匯入時是用商品名填的，一樣帶著【現貨】
  const images = await db.productImage.findMany({
    where: { alt: { contains: '現貨' } },
    select: { id: true, alt: true },
  })
  const imageChanges = images.flatMap((i) => {
    const alt = stripInStockTag(i.alt ?? '')
    return alt !== '' && alt !== i.alt ? [{ id: i.id, alt }] : []
  })

  // 描述裡的圖片 alt 也是。只改 alt="…" 屬性，描述文字本身不動
  const described = await db.product.findMany({
    where: { descriptionHtml: { contains: '現貨' } },
    select: { id: true, descriptionHtml: true },
  })
  const descriptionChanges = described.flatMap((p) => {
    const html = p.descriptionHtml!.replace(
      /(\balt=")([^"]*現貨[^"]*)(")/g,
      (_, open: string, alt: string, close: string) => open + stripInStockTag(alt) + close,
    )
    return html !== p.descriptionHtml ? [{ id: p.id, descriptionHtml: html }] : []
  })

  console.log(
    `\n共 ${changes.length} 件商品名稱、${imageChanges.length} 張商品圖、` +
      `${descriptionChanges.length} 件商品描述裡的圖片 alt 要改。`,
  )
  if (!apply) {
    console.log('這次只是預覽，沒有寫入。確認後加 --apply 再跑一次。')
    return
  }

  await db.$transaction([
    ...changes.map((c) =>
      db.product.update({
        where: { id: c.id },
        data: { name: c.newName, seoTitle: c.newSeoTitle },
      }),
    ),
    ...imageChanges.map((i) => db.productImage.update({ where: { id: i.id }, data: { alt: i.alt } })),
    ...descriptionChanges.map((d) =>
      db.product.update({ where: { id: d.id }, data: { descriptionHtml: d.descriptionHtml } }),
    ),
  ])
  console.log('已寫入。')
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => db.$disconnect())
