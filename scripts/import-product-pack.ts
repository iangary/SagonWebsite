/**
 * 把「官網新品更新包」轉成 seed 格式的商品資料 —— 只含清單上的那幾款，不必重新匯出整個蝦皮賣場。
 *
 * 更新包的結構（由蝦皮商品整理出來的）：
 *   <更新包>/<任意名稱>.xlsx
 *     工作表「新品清單」：款式、品牌、款號、販售方式（現貨／預購）、售價、蝦皮可售量、素材資料夾、蝦皮商品 ID
 *     工作表「待補圖片」：素材資料夾裡缺的商品內文圖，給「內文圖片序號」與蝦皮原圖連結
 *   <更新包>/商品素材/<素材資料夾>/
 *     商品文案.txt     「蝦皮商品名稱」「蝦皮分類」「蝦皮規格選項」「商品文案」四段
 *     3x4_商品相簿/    官網的商品圖（官網商品卡與相簿都是 3:4）
 *     商品內文圖/      依蝦皮描述中的順序，接在文案後面
 *     1x1_商品相簿/    不用：是蝦皮 1:1 版的同一批照片，多半還加了米色框
 *     尺寸圖/          不用：官網的尺寸寫在文案裡（與 import-shopee.ts 一致）
 *
 * 用法：
 *   npm run import:pack -- "C:\Users\…\SAGAN_Ian_官網新品更新包_2026-12-08"
 *   npx tsx scripts/upsert-products.ts prisma/seed-data/pack-<更新包名稱>.json --dry-run
 *
 * 產出：
 *   prisma/seed-data/pack-<更新包名稱>.json   只含這幾款，交給 scripts/upsert-products.ts 寫進資料庫
 *   prisma/seed-data/shopee.json              同步併入（同 ID 取代、新的放最前面），
 *                                             日後整包重灌或 export:pinkoi 才不會少了這幾款
 *   public/uploads/shopee/<蝦皮商品 ID>/<檔名>.webp
 *
 * 可重複執行：同一張圖（以內容的雜湊辨認）已經轉過就沿用。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import sharp from 'sharp'
import {
  CATEGORIES,
  IMAGE_ROOT,
  IMAGE_URL_PREFIX,
  OUT_JSON,
  SKIPPED,
  cleanProductName,
  cleanVariantName,
  detectBrand,
  encodeProductImage,
  imageBaseName,
  imageFileName,
  imageTag,
  parseDescription,
  renderDescription,
  summaryOf,
  type DescBlock,
  type ShopeeExport,
  type ShopeeImage,
  type ShopeeProduct,
} from './import-shopee'

const ROOT = path.resolve(import.meta.dirname, '..')
const SEED_DIR = path.join(ROOT, 'prisma', 'seed-data')
const MATERIAL_DIR = '商品素材'
const GALLERY_DIR = '3x4_商品相簿'
const DESC_DIR = '商品內文圖'
const COPY_FILE = '商品文案.txt'
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i
/** 素材沒寫規格選項名稱的欄名（蝦皮匯出檔的規格欄名多半是「顏色」，但這裡寫的是款號） */
const DEFAULT_OPTION_LABEL = '規格'

// ---------------------------------------------------------------------------
// 讀 xlsx：依工作表名稱，連同儲存格超連結
// ---------------------------------------------------------------------------

type Cell = { text: string; link: string | null }
type Sheet = Map<string, Cell>

function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function textOf(xml: string): string {
  let out = ''
  for (const m of xml.matchAll(/<(?:x:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:x:)?t>/g)) out += decodeXml(m[1])
  return out
}

/** 這份 Excel 的 XML 帶 x: 前綴，蝦皮的不帶；兩種都要能讀 */
export function readSheets(file: string): Map<string, Sheet> {
  const zip = unzipSync(readFileSync(file))
  const str = (name: string) => (zip[name] ? strFromU8(zip[name]) : '')
  const shared: string[] = []
  for (const m of str('xl/sharedStrings.xml').matchAll(/<(?:x:)?si>([\s\S]*?)<\/(?:x:)?si>/g)) shared.push(textOf(m[1]))

  const relTarget = (relsXml: string, id: string) => {
    const re = new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*>`)
    return /\bTarget="([^"]*)"/.exec(re.exec(relsXml)?.[0] ?? '')?.[1] ?? null
  }
  const workbookRels = str('xl/_rels/workbook.xml.rels')
  const sheets = new Map<string, Sheet>()

  for (const m of str('xl/workbook.xml').matchAll(/<(?:x:)?sheet\b([^>]*)\/?>/g)) {
    const name = decodeXml(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? '')
    const rid = /\br:id="([^"]*)"/.exec(m[1])?.[1]
    const target = rid ? relTarget(workbookRels, rid) : null
    if (!target) continue
    const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`
    const sheetXml = str(sheetPath)
    const sheetRels = str(path.posix.join(path.posix.dirname(sheetPath), '_rels', `${path.posix.basename(sheetPath)}.rels`))

    const cells: Sheet = new Map()
    for (const c of sheetXml.matchAll(/<(?:x:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:x:)?c>)/g)) {
      const ref = /\br="([A-Z]+\d+)"/.exec(c[1])?.[1]
      if (!ref) continue
      const type = /\bt="(\w+)"/.exec(c[1])?.[1]
      const inner = c[2] ?? ''
      const v = /<(?:x:)?v>([\s\S]*?)<\/(?:x:)?v>/.exec(inner)?.[1]
      let text = ''
      if (type === 's' && v !== undefined) text = shared[Number(v)] ?? ''
      else if (type === 'inlineStr') text = textOf(inner)
      else if (v !== undefined) text = decodeXml(v)
      cells.set(ref, { text: text.trim(), link: null })
    }
    for (const h of sheetXml.matchAll(/<(?:x:)?hyperlink\b([^>]*)\/?>/g)) {
      const ref = /\bref="([A-Z]+\d+)"/.exec(h[1])?.[1]
      const rid = /\br:id="([^"]*)"/.exec(h[1])?.[1]
      const link = rid ? relTarget(sheetRels, rid) : null
      if (!ref || !link) continue
      const cell = cells.get(ref) ?? { text: '', link: null }
      cells.set(ref, { ...cell, link: decodeXml(link) })
    }
    sheets.set(name, cells)
  }
  return sheets
}

function columnLetter(index: number): string {
  let s = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

/** 找到含有 firstHeader 的那一列當表頭，往下讀到空列為止；回傳 欄名 → 儲存格 */
export function readTable(sheet: Sheet, firstHeader: string): Record<string, Cell>[] {
  const headerRef = [...sheet.entries()].find(([, c]) => c.text === firstHeader)?.[0]
  if (!headerRef) throw new Error(`找不到表頭「${firstHeader}」`)
  const headerRow = Number(/\d+/.exec(headerRef)?.[0])
  const headers: [col: string, name: string][] = []
  for (let i = 0; i < 52; i++) {
    const col = columnLetter(i)
    const name = sheet.get(`${col}${headerRow}`)?.text
    if (name) headers.push([col, name])
  }
  const rows: Record<string, Cell>[] = []
  for (let r = headerRow + 1; ; r++) {
    const row: Record<string, Cell> = {}
    let any = false
    for (const [col, name] of headers) {
      const cell = sheet.get(`${col}${r}`) ?? { text: '', link: null }
      if (cell.text) any = true
      row[name] = cell
    }
    if (!any) break
    rows.push(row)
  }
  return rows
}

// ---------------------------------------------------------------------------
// 商品文案.txt
// ---------------------------------------------------------------------------

const COPY_SECTIONS = ['蝦皮商品名稱', '蝦皮分類', '蝦皮規格選項', '商品文案'] as const
type CopySection = (typeof COPY_SECTIONS)[number]

export function parseCopyFile(text: string): Partial<Record<CopySection, string>> {
  const out: Partial<Record<CopySection, string>> = {}
  let current: CopySection | null = null
  let buf: string[] = []
  const flush = () => {
    if (current) out[current] = buf.join('\n').trim()
    buf = []
  }
  for (const line of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')) {
    const header = COPY_SECTIONS.find((s) => line.trim() === s)
    if (header) {
      flush()
      current = header
      continue
    }
    buf.push(line)
  }
  flush()
  return out
}

/** 蝦皮後台的中文分類路徑（「女生衣著 > 睡衣 / 居家服 > 居家服」）→ 官網分類，對應 categoryKeyOf 的英文版 */
export function categoryKeyOfZh(zhPath: string): string {
  if (/浴袍|睡袍|晨袍/.test(zhPath)) return 'robes'
  if (/^女生衣著\s*>\s*睡衣/.test(zhPath)) return /洋裝|睡裙/.test(zhPath) ? 'nightdresses' : 'pajamas'
  if (/^男生衣著/.test(zhPath)) return 'men'
  if (/童|嬰/.test(zhPath)) return 'kids'
  if (/^女生衣著/.test(zhPath)) return 'womenswear'
  if (/配件|飾品|包包|美妝/.test(zhPath)) return 'accessories'
  return 'home'
}

// ---------------------------------------------------------------------------
// 圖片
// ---------------------------------------------------------------------------

type ImageSource = { kind: 'file'; file: string } | { kind: 'url'; url: string }

async function listImages(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  return (await readdir(dir))
    .filter((f) => IMAGE_EXT.test(f))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((f) => path.join(dir, f))
}

/** 同一張圖重跑時用來認出它：本機檔取內容雜湊，蝦皮原圖取圖片 ID 末 8 碼（與 import-shopee 相同，可沿用舊檔） */
async function tagOf(src: ImageSource): Promise<string> {
  if (src.kind === 'url') return imageTag(src.url.split('/').pop() ?? src.url)
  return createHash('sha1').update(await readFile(src.file)).digest('hex').slice(0, 8)
}

async function fetchImage(url: string): Promise<Buffer> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (error) {
      lastError = error
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    }
  }
  throw new Error(`下載失敗 ${url}：${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

async function saveImage(productId: string, base: string, role: string, src: ImageSource): Promise<ShopeeImage> {
  const file = imageFileName(base, role, await tagOf(src))
  const dest = path.join(IMAGE_ROOT, productId, file)
  // 存未編碼的原始檔名：後台刪圖（deleteUploadedFile）直接拿網址對應磁碟路徑
  const url = `${IMAGE_URL_PREFIX}/${productId}/${file}`
  if (existsSync(dest)) {
    const meta = await sharp(dest).metadata()
    return { url, width: meta.width ?? 0, height: meta.height ?? 0 }
  }
  const input = src.kind === 'file' ? await readFile(src.file) : await fetchImage(src.url)
  // 用途已知（相簿／內文圖），不必猜是不是尺寸表
  const out = await encodeProductImage(input)
  if (out === SKIPPED) throw new Error('unreachable')
  await mkdir(path.dirname(dest), { recursive: true })
  await writeFile(dest, out.data)
  return { url, width: out.width, height: out.height }
}

// ---------------------------------------------------------------------------

function toInt(cell: Cell | undefined, label: string, styleName: string): number {
  const n = Number.parseInt(cell?.text ?? '', 10)
  if (!Number.isFinite(n)) throw new Error(`${styleName}：「${label}」不是數字（${cell?.text ?? '空白'}）`)
  return n
}

async function main() {
  const packDir = process.argv[2]
  if (!packDir) {
    console.error('用法：npm run import:pack -- "<官網新品更新包資料夾>"')
    process.exit(1)
  }
  const xlsx = (await readdir(packDir)).filter((f) => f.endsWith('.xlsx') && !f.startsWith('~$'))
  if (xlsx.length !== 1) throw new Error(`${packDir} 裡要剛好一份 .xlsx，找到 ${xlsx.length} 份`)
  const sheets = readSheets(path.join(packDir, xlsx[0]))
  const listSheet = sheets.get('新品清單')
  if (!listSheet) throw new Error('Excel 裡找不到工作表「新品清單」')
  const rows = readTable(listSheet, '款式')
  const missing = sheets.get('待補圖片') ? readTable(sheets.get('待補圖片')!, '款式') : []

  const catalog: ShopeeExport | null = existsSync(OUT_JSON) ? JSON.parse(await readFile(OUT_JSON, 'utf8')) : null
  const shopId = catalog?.shopId ?? '15897506'
  const previous = new Map(catalog?.products.map((p) => [p.sourceId, p]) ?? [])

  console.log(`\n=== 讀取 ${xlsx[0]}：${rows.length} 款 ===\n`)
  const products: ShopeeProduct[] = []

  for (const row of rows) {
    const styleName = row['款式'].text
    const id = row['蝦皮商品 ID'].text
    if (!/^\d+$/.test(id)) throw new Error(`${styleName}：蝦皮商品 ID「${id}」不對`)
    const folder = path.join(packDir, MATERIAL_DIR, row['素材資料夾'].text)
    if (!existsSync(folder)) throw new Error(`${styleName}：找不到素材資料夾 ${folder}`)

    const copy = parseCopyFile(await readFile(path.join(folder, COPY_FILE), 'utf8'))
    const rawName = copy['蝦皮商品名稱']
    const body = copy['商品文案']
    if (!rawName || !body) throw new Error(`${styleName}：${COPY_FILE} 缺「蝦皮商品名稱」或「商品文案」`)
    const name = cleanProductName(rawName)
    const base = imageBaseName(name)

    // 商品圖：3:4 相簿依檔名順序
    const gallery = await listImages(path.join(folder, GALLERY_DIR))
    if (gallery.length === 0) throw new Error(`${styleName}：${GALLERY_DIR} 裡沒有圖`)
    const images: ShopeeImage[] = []
    for (const [i, file] of gallery.entries()) {
      images.push(await saveImage(id, base, `商品圖-${i + 1}`, { kind: 'file', file }))
    }

    // 內文圖：素材資料夾裡的依序填入，「待補圖片」的放在它指定的序號
    const local = await listImages(path.join(folder, DESC_DIR))
    const patches = new Map<number, string>()
    for (const m of missing.filter((r) => r['蝦皮商品 ID'].text === id)) {
      const url = m['蝦皮圖片來源'].link
      if (!url) throw new Error(`${styleName}：待補圖片第 ${m['內文圖片序號'].text} 張沒有連結`)
      patches.set(toInt(m['內文圖片序號'], '內文圖片序號', styleName), url)
    }
    const descSources: ImageSource[] = []
    for (let pos = 1, next = 0; next < local.length || patches.size > 0; pos++) {
      const url = patches.get(pos)
      if (url) {
        descSources.push({ kind: 'url', url })
        patches.delete(pos)
      } else if (next < local.length) {
        descSources.push({ kind: 'file', file: local[next++] })
      } else {
        throw new Error(`${styleName}：待補圖片的序號 ${[...patches.keys()].join('、')} 超出內文圖總數`)
      }
    }
    const descImages = new Map<string, ShopeeImage>()
    const blocks: DescBlock[] = parseDescription(body)
    for (const [i, src] of descSources.entries()) {
      const key = `desc-${i + 1}`
      descImages.set(key, await saveImage(id, base, `描述圖-${String(i + 1).padStart(2, '0')}`, src))
      blocks.push({ type: 'img', src: key })
    }

    // 規格：每款一個。已匯入過的沿用原本的規格 ID（SKU 不變，購物車與訂單照樣對得上）
    const preorder = row['販售方式'].text === '預購'
    if (!preorder && row['販售方式'].text !== '現貨') {
      throw new Error(`${styleName}：販售方式要是「現貨」或「預購」，不是「${row['販售方式'].text}」`)
    }
    const before = previous.get(id)
    const reuse = before?.variants.length === 1 ? before.variants[0] : null
    const optionName = cleanVariantName(copy['蝦皮規格選項'] ?? '') || null
    const optionLabel = (reuse && Object.keys(reuse.options)[0]) || DEFAULT_OPTION_LABEL

    const brandName = detectBrand(row['品牌'].text) ?? detectBrand(rawName)
    const shopeeCategory = copy['蝦皮分類'] ?? ''
    products.push({
      sourceId: id,
      sourceUrl: `https://shopee.tw/product/${shopId}/${id}`,
      rawName,
      name,
      brandName,
      categoryKey: categoryKeyOfZh(shopeeCategory),
      shopeeCategory,
      status: 'ACTIVE',
      summary: summaryOf(blocks),
      descriptionHtml: renderDescription(blocks, descImages, name),
      images,
      variants: [
        {
          sourceId: reuse?.sourceId ?? id,
          name: optionName ?? '單一規格',
          options: optionName ? { [optionLabel]: optionName } : {},
          price: toInt(row['售價（NT$）'], '售價', styleName),
          // 預購一律 0：蝦皮的可售量含預購接單數，不是手上的現貨（同 import-shopee 的 variantIsPreorder）
          stock: preorder ? 0 : toInt(row['蝦皮可售量'], '蝦皮可售量', styleName),
          preorder,
        },
      ],
    })

    console.log(
      `  ${before ? '更新' : '新增'} ${name}\n` +
        `      ${brandName ?? '（無品牌）'}／${categoryKeyOfZh(shopeeCategory)}／NT$${products.at(-1)!.variants[0].price}` +
        `／${preorder ? '預購' : `現貨 ${products.at(-1)!.variants[0].stock} 件`}` +
        `／商品圖 ${images.length} 張、內文圖 ${descImages.size} 張`,
    )
  }

  const packName = path.basename(path.resolve(packDir))
  const out: ShopeeExport = {
    importedAt: new Date().toISOString(),
    shopId,
    sourceFiles: [`${packName}/${xlsx[0]}`],
    categories: CATEGORIES,
    products,
  }
  await mkdir(SEED_DIR, { recursive: true })
  const packFile = path.join(SEED_DIR, `pack-${packName}.json`)
  await writeFile(packFile, JSON.stringify(out, null, 2))

  if (catalog) {
    const ids = new Set(products.map((p) => p.sourceId))
    catalog.products = [...products, ...catalog.products.filter((p) => !ids.has(p.sourceId))]
    if (!catalog.sourceFiles.includes(out.sourceFiles[0])) catalog.sourceFiles.push(out.sourceFiles[0])
    await writeFile(OUT_JSON, JSON.stringify(catalog, null, 2))
  }

  console.log(`\n已寫入 ${path.relative(ROOT, packFile)}`)
  if (catalog) console.log(`並併入 ${path.relative(ROOT, OUT_JSON)}（共 ${catalog.products.length} 件）`)
  console.log(`\n接著執行：npx tsx scripts/upsert-products.ts ${path.relative(ROOT, packFile).replace(/\\/g, '/')} --dry-run\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('匯入失敗：', err)
    process.exit(1)
  })
}
