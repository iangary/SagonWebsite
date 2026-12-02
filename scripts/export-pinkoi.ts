/**
 * 把官網的商品目錄（prisma/seed-data/shopee.json）填進 Pinkoi「大量建立商品」的 Excel 模板。
 *
 * Pinkoi 設計館管理平台 → 商品管理 → 大量建立商品 → 下載模板（販售許可選「授權販售」、欄位選「一般欄位」）。
 * 上傳填好的模板只會產生「草稿」，要在後台草稿區批次上架才會公開。
 *
 * 用法：
 *   npm run export:pinkoi -- --template "<Pinkoi_bl_template_….xlsx>"
 *
 *   --exclude      已經在 Pinkoi 上的商品，不再建一次。JSON 陣列，內容是蝦皮商品 ID（shopee.json 的 sourceId）。
 *                  預設 prisma/seed-data/pinkoi-existing.json。Pinkoi 的商品沒有我們的 ID，只能靠名稱人工對照，
 *                  這份清單要自己維護 —— 上傳成功後把這次建的 ID 加進去，下次才不會重複建。
 *   --gallery      商品圖清單，預設 out/pinkoi/gallery/manifest.json（先跑 npm run pinkoi:gallery 產生）。
 *                  **這是正規做法**：蝦皮原圖、第一張是有外框的主圖、湊滿 9 張（見 scripts/pinkoi-gallery.ts）。
 *                  清單裡沒有的商品才退回用官網裁過外框的 webp，並在 report 標出來。
 *   --skip-images  （只在退回官網圖時用）不放上 Pinkoi 的官網圖片網址，預設 prisma/seed-data/pinkoi-skip-images.json
 *   --base-url     圖片網址前綴，預設 https://chenkuanyi.com.tw
 *
 * 產出（都在 out/pinkoi/，不進版控）：
 *   pinkoi-batch-N.xlsx               填好的模板，每份最多 490 列
 *   images/<商品ID>/<識別碼>.jpg        只有退回官網圖的商品才有，要放上正式站的 /uploads/pinkoi/
 *   report.md                         建了哪些、略過哪些、哪些要人工看一眼
 *   商品圖本身在 out/pinkoi/gallery/，要放上正式站的 /uploads/pinkoi/gallery/ 才抓得到
 *
 * Pinkoi 的規定，以及這裡怎麼對應：
 *   - 授權品牌只能填設計館已核准的品牌 —— 直接讀模板 hidden 工作表的清單，沒核准的品牌整件略過
 *   - 商品名稱最長 60（中文字算 2）、不能放設計館名稱 —— 拿掉【現貨】這類前綴與「店｜」「自留推薦｜」，太長先刪「韓國睡衣」再從尾巴刪詞
 *   - 商品圖只吃 jpg/png 網址、寬度要超過 1000px —— pinkoi:gallery 產生的蝦皮原圖 JPG（寬至少 1080）
 *   - 購買方式一件商品只能選一種 —— 全部規格都是預購的用「接單訂製 28 天」（官網寫 10–20 個工作天），否則「現貨 1 天」
 *     兩者混合時現貨優先，預購規格的名稱後面加（預購）並在描述開頭說明
 *   - 數量 0 會顯示售完 —— 預購規格（官網庫存是 0）填 PREORDER_QTY
 *
 * 兩邊的庫存不會同步：Pinkoi 賣掉要自己扣蝦皮與官網，反之亦然。
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import sharp from 'sharp'
import type { ShopeeExport, ShopeeProduct, ShopeeVariant } from './import-shopee'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = path.join(ROOT, 'prisma', 'seed-data', 'shopee.json')
const OUT_DIR = path.join(ROOT, 'out', 'pinkoi')
const DEFAULT_EXCLUDE = path.join(ROOT, 'prisma', 'seed-data', 'pinkoi-existing.json')
const DEFAULT_SKIP_IMAGES = path.join(ROOT, 'prisma', 'seed-data', 'pinkoi-skip-images.json')

const DATA_SHEET = 'xl/worksheets/sheet2.xml'
const LIST_SHEET = 'xl/worksheets/sheet6.xml'
/** 模板第 1–9 列是標題與範例，從第 10 列開始填 */
const FIRST_ROW = 10
/** 模板的下拉選單只套到第 500 列 */
const MAX_ROWS_PER_FILE = 490

const MAX_IMAGES = 9
const MIN_IMAGE_WIDTH = 1080
const JPEG_QUALITY = 90
const NAME_MAX = 60
const SUMMARY_MIN = 15
const SUMMARY_MAX = 120
const DESCRIPTION_MAX = 10000
const VARIANT_LABEL_MAX = 36
const LEAD_DAYS = 1
const PREORDER_DAYS = 28
const PREORDER_QTY = 10

const FIXED = {
  license: '授權販售',
  category: '衣著良品 > 睡衣/居家服 - 28',
  made: '機器製造',
  origin: 'KR 韓國',
  shipping: '沿用預選運費規則',
  customSpec: '自訂',
}

// ---------------------------------------------------------------------------
// 文字整理
// ---------------------------------------------------------------------------

/** Pinkoi 後台的算法：中日韓文字與全形符號算 2，其他算 1 */
export function pinkoiLength(s: string): number {
  let n = 0
  for (const ch of s) n += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1
  return n
}

const NOISE_SEGMENTS = new Set(['店', '自留推薦'])

export function pinkoiName(name: string, max = NAME_MAX, brand?: string | null): string {
  const segments = name
    .replace(/【[^】]*】/g, ' ')
    .replace(/SAGAN\s*莎岡選品店|莎岡選品店|SAGAN/gi, ' ')
    // Pinkoi 不收的符號（上傳時回報「無法填寫特殊字元或符號」）；・與 + 現有商品就有用，可以留
    // 【】也列進來：成對的上一行已經拿掉，剩下的是蝦皮標題打錯的單邊括號（「【現貨】】ULLALA…」）
    .replace(/[／/（）()［］[\]「」『』〈〉《》【】★☆♥♡⛔!！?？#＃*＊~～]/gu, ' ')
    .split('｜')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s && !NOISE_SEGMENTS.has(s))
  let s = segments.join(' ')
  // 【預購｜LUNALUZ 台灣經銷】這種前綴拿掉後品牌名也跟著不見，補回開頭
  if (brand && !s.toLowerCase().includes(brand.toLowerCase())) s = `${brand} ${s}`
  if (pinkoiLength(s) > max) s = s.replace(/\s*韓國睡衣\s*/g, ' ').replace(/\s+/g, ' ').trim()
  const words = s.split(' ')
  while (pinkoiLength(words.join(' ')) > max && words.length > 2) words.pop()
  s = words.join(' ')
  while (pinkoiLength(s) > max) s = [...s].slice(0, -1).join('')
  return s.trim()
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

/** 官網的描述 HTML → Pinkoi 的純文字描述（圖片拿掉，Pinkoi 描述欄放不了圖） */
export function htmlToText(html: string): string {
  const text = decodeEntities(
    html
      .replace(/<img[^>]*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n\n')
      .replace(/<[^>]+>/g, ''),
  )
  return text
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 規格名稱有時夾著原廠貨號（26-06231粉色、海軍藍23-07931、B26235WPSLN【L】），
 * 貨號放「商品貨號」欄，剩下的才是選項名稱。
 */
const CODE = /[A-Z]?\d{5}[A-Z]{3,}[A-Z0-9]*(?:-[A-Z0-9]+)?|\d{2}-\d{5}/
const SOLD_OUT = /⛔|斷貨|售完|完售|缺貨/gu

export function splitVariantName(name: string): { code: string | null; label: string | null; soldOut: boolean } {
  if (!name || name === '單一規格') return { code: null, label: null, soldOut: false }
  const soldOut = name.search(SOLD_OUT) >= 0
  const code = CODE.exec(name)?.[0] ?? null
  const label = (code ? name.replace(code, ' ') : name)
    .replace(SOLD_OUT, ' ')
    .replace(/[【】[\]()（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return { code, label: label || null, soldOut }
}

const MATERIALS: [RegExp, string][] = [
  [/羊毛|wool/i, '羊毛'],
  [/天絲|萊賽爾|lyocell|tencel|莫代爾|modal|人造絲|嫘縈|rayon|viscose|緞面|satin/i, '其他人造纖維'],
  [/聚酯|polyester|羊羔絨|珊瑚絨|短絨|絲絨|velvet|fleece|75D/i, '聚酯纖維'],
  [/棉|cotton|雙層紗|紗布|亞麻|linen/i, '棉．麻'],
]

/** 先看描述裡「材質／Fabric」那一段，沒有再看商品名稱；都判斷不出來就當棉 */
export function materialOf(name: string, description: string): string {
  const section = /(?:材質|Fabric)[^\n]*\n?([^\n]*\n?[^\n]*)/i.exec(description)
  for (const source of [section?.[0] ?? '', name]) {
    let best: { at: number; value: string } | null = null
    for (const [re, value] of MATERIALS) {
      const at = source.search(re)
      if (at >= 0 && (!best || at < best.at)) best = { at, value }
    }
    if (best) return best.value
  }
  return '棉．麻'
}

const COLORS: [RegExp, string][] = [
  [/黑/, '黑色'],
  [/灰/, '灰色'],
  [/咖啡|棕|latte|摩卡|可可/i, '咖啡色'],
  [/酒紅|紅/, '紅色'],
  [/粉|玫瑰|蜜桃|pink/i, '粉紅色'],
  [/紫|薰衣草/, '紫色'],
  [/藍|海軍|靛|navy|blue/i, '藍色'],
  [/綠|薄荷|若芽|green/i, '綠色'],
  [/黃|檸檬|yellow/i, '黃色'],
  [/橘|橙/, '橘色'],
  [/米|杏|燕麥|卡其|駝/, '卡其色'],
  [/白|象牙|奶油|奶霧|cream|ivory/i, '白色'],
]

/** 顏色是選填，只從名稱最後一段（通常是顏色）判斷，判斷不出來就留空 */
export function colorOf(name: string): string | null {
  const parts = name.split('｜')
  const tail = parts.length > 1 ? parts[parts.length - 1] : name
  for (const [re, value] of COLORS) if (re.test(tail)) return value
  return null
}

export function tagsOf(name: string, description: string): string[] {
  const text = `${name}\n${description}`
  const tags = ['睡衣', '居家服', '家居服']
  const add = (re: RegExp, tag: string) => {
    if (re.test(text) && !tags.includes(tag)) tags.push(tag)
  }
  add(/套裝|兩件式/, '睡衣套裝')
  add(/洋裝|睡裙/, '連身睡裙')
  add(/睡袍|浴袍|罩衫/, '睡袍')
  add(/純棉|100%\s*(?:棉|cotton)/i, '純棉睡衣')
  add(/蕾絲/, '蕾絲')
  add(/雙層紗/, '雙層紗')
  add(/天絲/, '天絲')
  add(/格紋/, '格紋')
  add(/Bra|胸墊/i, '內含胸墊')
  add(/./, '韓國')
  return tags.slice(0, 10)
}

const SHOPEE_WORDS = /蝦皮|聊聊|shopee|賣場|關注我們|按讚/i

// ---------------------------------------------------------------------------
// 一件商品 → 模板的列
// ---------------------------------------------------------------------------

type Cell = string | number | null
type Row = Record<string, Cell>

export type ListingPlan = {
  product: ShopeeProduct
  name: string
  images: { source: string; file: string; url: string }[]
  rows: Row[]
  notes: string[]
}

function summaryOf(p: ShopeeProduct, name: string, brand: string): string {
  let s = (p.summary ?? '').replace(/\s+/g, ' ').trim()
  if ([...s].length < SUMMARY_MIN) s = `${name}，韓國 ${brand} 官方授權睡衣${s ? `。${s}` : ''}`
  return [...s].slice(0, SUMMARY_MAX).join('')
}

/** 圖片檔名取官網檔名末段的識別碼（蝦皮圖片 ID 末 8 碼）：重跑時同一張圖對到同一個檔，不受排除清單影響順序 */
export function pinkoiImageFile(sourceId: string, siteUrl: string): string {
  const base = path.posix.basename(siteUrl).replace(/\.[a-z0-9]+$/i, '')
  const tag = base.slice(base.lastIndexOf('-') + 1).replace(/[^a-z0-9]/gi, '') || base.replace(/[^a-z0-9]/gi, '')
  return path.posix.join(sourceId, `${tag}.jpg`)
}

/**
 * @param gallery pinkoi:gallery 產生的檔案（`<蝦皮ID>/01.jpg` …），有就直接用；沒有才退回官網圖
 */
export function planListing(
  p: ShopeeProduct,
  baseUrl: string,
  skipImages: ReadonlySet<string> = new Set(),
  gallery?: readonly string[],
): ListingPlan {
  const brand = p.brandName ?? ''
  const name = pinkoiName(p.name, NAME_MAX, brand)
  const notes: string[] = []
  if (name !== pinkoiName(p.name, Number.POSITIVE_INFINITY, brand)) notes.push(`名稱太長已截短：${p.name}`)

  const preorderCount = p.variants.filter((v) => v.preorder).length
  const allPreorder = preorderCount === p.variants.length
  const mixed = preorderCount > 0 && !allPreorder

  let description = htmlToText(p.descriptionHtml ?? '')
  if (mixed) description = `※ 標示（預購）的規格約於付款後 10–20 個工作天出貨，其餘為現貨。\n\n${description}`
  if ([...description].length < 15) description = `${name}\n\n${description}`.trim()
  description = [...description].slice(0, DESCRIPTION_MAX).join('')
  if (SHOPEE_WORDS.test(description)) {
    const hit = SHOPEE_WORDS.exec(description)
    notes.push(`描述提到「${hit?.[0]}」，上架前看一下是否要改`)
  }

  // source 空字串 = 圖已經是 pinkoi:gallery 做好的 JPG，不用再轉檔
  const images = gallery?.length
    ? gallery.slice(0, MAX_IMAGES).map((file) => ({ source: '', file, url: `${baseUrl}/uploads/pinkoi/gallery/${file}` }))
    : p.images
        .filter((img) => !skipImages.has(img.url))
        .slice(0, MAX_IMAGES)
        .map((img) => {
          const file = pinkoiImageFile(p.sourceId, img.url)
          return { source: img.url, file, url: `${baseUrl}/uploads/pinkoi/${file}` }
        })
  if (!gallery?.length) notes.push('不在 pinkoi:gallery 清單裡，改用官網裁過外框的圖（第一張不是蝦皮外框主圖）')
  if (images.length === 0) notes.push('沒有商品圖，草稿建好後要手動補')

  const multi = p.variants.length > 1
  const labels = new Set<string>()
  const variantRows = p.variants.map((v: ShopeeVariant, i) => {
    const { code, label, soldOut } = splitVariantName(v.name)
    let option: string | null = null
    if (multi) {
      option = label ?? code ?? `款式 ${i + 1}`
      if (labels.has(option)) option = `${option} ${code ?? i + 1}`
      labels.add(option)
      if (mixed && v.preorder) option = `${option}（預購）`
      option = [...option].slice(0, VARIANT_LABEL_MAX).join('')
    }
    return {
      L: multi ? FIXED.customSpec : null,
      M: option,
      P: code,
      // 規格名稱寫了斷貨的，預購也不開
      Q: soldOut ? 0 : v.preorder ? PREORDER_QTY : v.stock,
      R: v.price,
    }
  })

  const first: Row = {
    B: FIXED.license,
    C: brand,
    D: images.map((i) => i.url).join(', '),
    E: name,
    F: FIXED.category,
    G: FIXED.made,
    H: FIXED.origin,
    I: allPreorder ? null : LEAD_DAYS,
    J: allPreorder ? PREORDER_DAYS : null,
    U: materialOf(p.name, description),
    V: colorOf(p.name),
    X: /男款|男士|男生|\bmen\b/i.test(p.name) || p.categoryKey === 'men' ? '給他' : '給她',
    Y: tagsOf(p.name, description).join(', '),
    Z: summaryOf(p, name, brand),
    AA: description,
    AC: FIXED.shipping,
  }

  return {
    product: p,
    name,
    images,
    rows: variantRows.map((v, i) => (i === 0 ? { ...first, ...v } : { ...v })),
    notes,
  }
}

// ---------------------------------------------------------------------------
// 模板 xlsx（改 XML，不經試算表套件 —— 下拉選單、欄寬、說明列都原封不動）
// ---------------------------------------------------------------------------

function escapeXml(s: string): string {
  return s
    // XML 1.0 不允許的控制字元
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function cellXml(ref: string, value: Cell): string {
  if (value === null || value === '') return ''
  if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`
}

function columnIndex(col: string): number {
  let n = 0
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

export function rowsXml(rows: Row[], firstRow = FIRST_ROW): string {
  return rows
    .map((row, i) => {
      const r = firstRow + i
      const cells = Object.entries(row)
        .sort(([a], [b]) => columnIndex(a) - columnIndex(b))
        .map(([col, v]) => cellXml(`${col}${r}`, v))
        .join('')
      return `<row r="${r}">${cells}</row>`
    })
    .join('')
}

/** hidden 工作表 A 欄 = 這個設計館已核准的授權品牌 */
export function approvedBrands(listSheetXml: string): string[] {
  const brands: string[] = []
  const re = /<c r="A\d+"[^>]*>(?:<is>)?<t[^>]*>([^<]*)<\/t>/g
  for (let m = re.exec(listSheetXml); m; m = re.exec(listSheetXml)) brands.push(decodeEntities(m[1]))
  return brands
}

function fillTemplate(template: Record<string, Uint8Array>, rows: Row[]): Uint8Array {
  const sheet = strFromU8(template[DATA_SHEET])
  // 第 10 列之後是模板預填的預設值（販售許可、產地），整段換成我們的資料
  const start = sheet.indexOf(`<row r="${FIRST_ROW}"`)
  const end = sheet.indexOf('</sheetData>')
  if (start < 0 && end < 0) throw new Error('模板格式變了：找不到資料列')
  const head = sheet.slice(0, start >= 0 ? start : end)
  const last = FIRST_ROW + rows.length - 1
  const filled = (head + rowsXml(rows) + sheet.slice(end)).replace(
    /<dimension ref="A1:([A-Z]+)\d+"\/>/,
    `<dimension ref="A1:$1${Math.max(last, 9)}"/>`,
  )
  return zipSync({ ...template, [DATA_SHEET]: strToU8(filled) }, { level: 6 })
}

// ---------------------------------------------------------------------------

async function writeImage(source: string, dest: string): Promise<void> {
  if (existsSync(dest)) return
  // 存的是未編碼的網址，直接對應 public 底下的路徑
  const input = path.join(ROOT, 'public', ...source.split('/').filter(Boolean))
  const meta = await sharp(input).metadata()
  const width = meta.width ?? 0
  await mkdir(path.dirname(dest), { recursive: true })
  await sharp(input)
    .resize(width < MIN_IMAGE_WIDTH ? { width: MIN_IMAGE_WIDTH, kernel: 'lanczos3' } : undefined)
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .withMetadata({ density: 72 })
    .toFile(dest)
}

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const templatePath = argOf('template')
  if (!templatePath) {
    console.error('用法：npm run export:pinkoi -- --template "<Pinkoi 模板.xlsx>" [--exclude <清單.json>]')
    process.exit(1)
  }
  const baseUrl = (argOf('base-url') ?? 'https://chenkuanyi.com.tw').replace(/\/$/, '')
  const readList = (file: string | undefined): Set<string> =>
    new Set(file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : [])
  const exclude = readList(argOf('exclude') ?? DEFAULT_EXCLUDE)
  const skipImages = readList(argOf('skip-images') ?? DEFAULT_SKIP_IMAGES)
  const galleryPath = argOf('gallery') ?? path.join(OUT_DIR, 'gallery', 'manifest.json')
  const gallery = new Map<string, string[]>(
    existsSync(galleryPath)
      ? (JSON.parse(readFileSync(galleryPath, 'utf8')) as { sourceId: string; files: string[] }[]).map((e) => [e.sourceId, e.files])
      : [],
  )
  console.log(`已在 Pinkoi 的商品 ${exclude.size} 件、商品圖清單 ${gallery.size} 件`)
  if (gallery.size === 0) console.warn('⚠ 找不到商品圖清單，先跑 npm run pinkoi:gallery；這次會退回用官網裁過外框的圖')

  const template = unzipSync(readFileSync(templatePath))
  const brands = approvedBrands(strFromU8(template[LIST_SHEET]))
  console.log(`\n已核准的授權品牌：${brands.join('、')}`)

  const catalog: ShopeeExport = JSON.parse(readFileSync(CATALOG, 'utf8'))
  const skipped: string[] = []
  const plans: ListingPlan[] = []
  for (const p of catalog.products) {
    if (p.status !== 'ACTIVE') skipped.push(`下架中：${p.name}`)
    else if (!p.brandName || !brands.includes(p.brandName)) skipped.push(`品牌未核准（${p.brandName ?? '無品牌'}）：${p.name}`)
    else if (exclude.has(p.sourceId)) skipped.push(`已在 Pinkoi：${p.name}`)
    else if (p.variants.every((v) => !v.preorder && v.stock <= 0)) skipped.push(`全部售完：${p.name}`)
    else plans.push(planListing(p, baseUrl, skipImages, gallery.get(p.sourceId)))
  }

  const fallback = plans.flatMap((p) => p.images.filter((img) => img.source))
  if (fallback.length > 0) {
    console.log(`\n=== 官網圖轉 JPG（${fallback.length} 張，不在商品圖清單裡的商品）===`)
    for (const img of fallback) await writeImage(img.source, path.join(OUT_DIR, 'images', img.file))
  }

  // 依列數分檔，同一件商品的規格不拆開；每份檔案的上傳編號都從 1 開始
  const files: ListingPlan[][] = [[]]
  let used = 0
  for (const plan of plans) {
    if (used + plan.rows.length > MAX_ROWS_PER_FILE) {
      files.push([])
      used = 0
    }
    files[files.length - 1].push(plan)
    used += plan.rows.length
  }
  await mkdir(OUT_DIR, { recursive: true })
  for (const [i, group] of files.entries()) {
    const rows = group.flatMap((plan, n) => plan.rows.map((r) => ({ A: n + 1, ...r })))
    const out = path.join(OUT_DIR, `pinkoi-batch-${i + 1}.xlsx`)
    await writeFile(out, fillTemplate(template, rows))
    console.log(`已寫入 ${path.relative(ROOT, out)}：${group.length} 件、${rows.length} 列`)
  }

  const flagged = plans.filter((p) => p.notes.length > 0)
  const report = [
    `# Pinkoi 大量建立商品`,
    '',
    `- 建立：${plans.length} 件（預購 ${plans.filter((p) => p.rows[0].J).length} 件）`,
    `- 略過：${skipped.length} 件`,
    `- 圖片：上傳 out/pinkoi/images/ 到正式站 /uploads/pinkoi/ 後，Pinkoi 才抓得到`,
    '',
    `## 要人工看一眼（${flagged.length}）`,
    ...flagged.flatMap((p) => [`- ${p.name}`, ...p.notes.map((n) => `  - ${n}`)]),
    '',
    `## 建立的商品`,
    ...plans.map((p) => `- ${p.name}（${p.product.brandName}，${p.rows.length} 個規格，${p.images.length} 張圖）`),
    '',
    `## 略過`,
    ...skipped.map((s) => `- ${s}`),
    '',
  ].join('\n')
  await writeFile(path.join(OUT_DIR, 'report.md'), report)
  console.log(`\n建立 ${plans.length} 件、略過 ${skipped.length} 件、要人工看的 ${flagged.length} 件 → out/pinkoi/report.md\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('匯出失敗：', err)
    process.exit(1)
  })
}
