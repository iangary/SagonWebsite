/**
 * Pinkoi 商品圖：直接用蝦皮上的原圖（不裁外框），每件湊滿 9 張。
 *
 * 官網匯入時會把「米色底 + 四角品牌 logo」的外框裁掉、尺寸表不收（見 import-shopee.ts），
 * 但 Pinkoi 上的商品要和蝦皮一樣：第一張就是有外框的主圖，其他圖也照蝦皮原樣。
 * 所以這裡重新從蝦皮匯出檔拿原圖網址，不用官網裁過的 webp。
 *
 * 用法：
 *   npm run pinkoi:gallery -- "<放三份 mass_update_*.xlsx 的資料夾>" [--ids <蝦皮商品 ID 的 JSON 陣列>]
 *
 *   --ids  只做這些商品，預設是 prisma/seed-data/pinkoi-existing.json（已在 Pinkoi 上的商品）
 *
 * 順序（最多 9 張，Pinkoi 的上限）：
 *   主圖 → 商品圖 1–8 → 規格圖 → 描述裡的圖，湊到 8 張後最後一格留給尺寸表；沒有尺寸表就全放照片。
 *   尺寸表放最後是因為 Pinkoi 的描述放不了圖，尺寸只能靠商品圖給。
 *
 * 產出（不進版控）：
 *   out/pinkoi/gallery/<蝦皮商品ID>/01.jpg … 09.jpg   寬至少 1080、72dpi、JPG（Pinkoi 規定寬度 > 1000px）
 *   out/pinkoi/gallery/manifest.json                 每件商品的 Pinkoi 名稱與圖檔順序，給後台逐件換圖用
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { isSizeChart } from './image-frame'
import {
  HEADER_ROWS,
  latestExport,
  parseDescription,
  readFirstSheet,
  SHOPEE_IMAGE_URL,
  type Row,
  type ShopeeExport,
} from './import-shopee'
import { pinkoiName } from './export-pinkoi'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = path.join(ROOT, 'prisma', 'seed-data', 'shopee.json')
const DEFAULT_IDS = path.join(ROOT, 'prisma', 'seed-data', 'pinkoi-existing.json')
const OUT_DIR = path.join(ROOT, 'out', 'pinkoi', 'gallery')

const MAX_IMAGES = 9
const MIN_WIDTH = 1080
const MAX_DIMENSION = 2000
const JPEG_QUALITY = 90
const CONCURRENCY = 8
const ANALYSIS_SIZE = 64

export type GallerySource = { url: string; role: string }
export type GalleryEntry = { sourceId: string; name: string; files: string[]; roles: string[] }

const cell = (row: Row, i: number) => (row[i] ?? '').trim()

/** 媒體資訊檔一列 → 依蝦皮顯示順序的圖：主圖、商品圖 1–8、規格圖；尺寸表另外回傳 */
export function mediaImages(row: Row): { photos: GallerySource[]; sizeChart: string | null } {
  const photos: GallerySource[] = []
  const slots: [number, string][] = [
    [4, '主圖'],
    ...[5, 6, 7, 8, 9, 10, 11, 12].map((c, i): [number, string] => [c, `商品圖-${i + 1}`]),
    ...[17, 19, 21, 23, 25, 27, 29, 31, 33].map((c, i): [number, string] => [c, cell(row, c - 1) || `規格-${i + 1}`]),
  ]
  for (const [col, role] of slots) {
    const url = cell(row, col)
    if (SHOPEE_IMAGE_URL.test(url)) photos.push({ url, role })
  }
  const chart = cell(row, 14)
  return { photos, sizeChart: SHOPEE_IMAGE_URL.test(chart) ? chart : null }
}

/**
 * 挑出最多 9 張：照片依序放，有尺寸表時最後一格留給它。
 * 描述圖裡也可能夾著尺寸表（isChart 判斷），它們一樣排到最後。
 */
export function pickGallery(
  photos: GallerySource[],
  sizeCharts: GallerySource[],
  max = MAX_IMAGES,
): GallerySource[] {
  const seen = new Set<string>()
  const unique = (list: GallerySource[]) =>
    list.filter((s) => {
      const id = SHOPEE_IMAGE_URL.exec(s.url)?.[1] ?? s.url
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
  const pics = unique(photos)
  const charts = unique(sizeCharts)
  const room = charts.length > 0 ? max - 1 : max
  return [...pics.slice(0, room), ...charts.slice(0, max - Math.min(pics.length, room))].slice(0, max)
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
      if (error instanceof Error && error.message === 'HTTP 404') break
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    }
  }
  throw lastError
}

async function looksLikeSizeChart(input: Buffer): Promise<boolean> {
  const { data, info } = await sharp(input)
    .rotate()
    .removeAlpha()
    .resize(ANALYSIS_SIZE, ANALYSIS_SIZE, { fit: 'inside' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  return isSizeChart({ data, width: info.width, height: info.height })
}

async function toPinkoiJpeg(input: Buffer, dest: string): Promise<void> {
  // 先轉正再量尺寸：手機照片的 EXIF 方向會讓 metadata 的寬高對調
  const upright = await sharp(input).rotate().toBuffer()
  const { width = 0, height = 0 } = await sharp(upright).metadata()
  let pipeline = sharp(upright)
  if (width < MIN_WIDTH) pipeline = pipeline.resize({ width: MIN_WIDTH, kernel: 'lanczos3' })
  else if (Math.max(width, height) > MAX_DIMENSION)
    pipeline = pipeline.resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside' })
  await pipeline
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .withMetadata({ density: 72 })
    .toFile(dest)
}

async function pool<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) await worker(items[next++])
    }),
  )
}

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const dir = process.argv[2]
  if (!dir || dir.startsWith('--')) {
    console.error('用法：npm run pinkoi:gallery -- "<蝦皮匯出檔資料夾>" [--ids <清單.json>]')
    process.exit(1)
  }
  const ids: string[] = JSON.parse(readFileSync(argOf('ids') ?? DEFAULT_IDS, 'utf8'))
  const catalog: ShopeeExport = JSON.parse(readFileSync(CATALOG, 'utf8'))
  const files = await readdir(dir)
  const media = new Map(
    readFirstSheet(latestExport(dir, files, 'media'))
      .slice(HEADER_ROWS)
      .map((r) => [cell(r, 0), r] as const),
  )
  const basic = new Map(
    readFirstSheet(latestExport(dir, files, 'basic'))
      .slice(HEADER_ROWS)
      .map((r) => [cell(r, 0), r] as const),
  )

  const entries: GalleryEntry[] = []
  const missing: string[] = []
  let done = 0
  await mkdir(OUT_DIR, { recursive: true })

  await pool(ids, async (id) => {
    const product = catalog.products.find((p) => p.sourceId === id)
    const row = media.get(id)
    if (!product || !row) {
      missing.push(id)
      return
    }
    const { photos, sizeChart } = mediaImages(row)
    const descImages = parseDescription(basic.get(id)?.[3] ?? '')
      .filter((b) => b.type === 'img')
      .map((b, i) => ({ url: (b as { src: string }).src, role: `描述圖-${String(i + 1).padStart(2, '0')}` }))

    // 描述圖要先下載才知道是不是尺寸表；只看到湊滿為止，不用全部下載
    const charts: GallerySource[] = sizeChart ? [{ url: sizeChart, role: '尺寸表' }] : []
    const pics = [...photos]
    const buffers = new Map<string, Buffer>()
    for (const img of descImages) {
      if (pics.length >= MAX_IMAGES && charts.length > 0) break
      const buf = await fetchImage(img.url)
      buffers.set(img.url, buf)
      if (await looksLikeSizeChart(buf)) charts.push({ ...img, role: `${img.role}（尺寸表）` })
      else pics.push(img)
    }

    const picked = pickGallery(pics, charts)
    const outDir = path.join(OUT_DIR, id)
    await mkdir(outDir, { recursive: true })
    const names: string[] = []
    for (const [i, img] of picked.entries()) {
      const file = `${String(i + 1).padStart(2, '0')}.jpg`
      const dest = path.join(outDir, file)
      if (!existsSync(dest)) await toPinkoiJpeg(buffers.get(img.url) ?? (await fetchImage(img.url)), dest)
      names.push(path.posix.join(id, file))
    }
    entries.push({
      sourceId: id,
      name: pinkoiName(product.name, 60, product.brandName),
      files: names,
      roles: picked.map((p) => p.role),
    })
    if (++done % 20 === 0) console.log(`  ${done}/${ids.length}`)
  })

  entries.sort((a, b) => ids.indexOf(a.sourceId) - ids.indexOf(b.sourceId))
  await writeFile(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(entries, null, 1))
  const total = entries.reduce((n, e) => n + e.files.length, 0)
  console.log(`\n${entries.length} 件、${total} 張 → ${path.relative(ROOT, OUT_DIR)}`)
  if (missing.length > 0) console.log(`蝦皮匯出檔裡找不到 ${missing.length} 件：${missing.join(', ')}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('失敗：', err)
    process.exit(1)
  })
}
