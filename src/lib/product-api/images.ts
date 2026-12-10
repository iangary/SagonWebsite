import 'server-only'
import dns from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, fetch, type Response } from 'undici'
import {
  MAX_UPLOAD_BYTES,
  saveProductImages,
  type SavedImage,
  type UploadFailure,
} from '@/lib/uploads'

/**
 * 從網址下載商品圖，交給 saveProductImages 走跟後台上傳同一條處理（sharp 解碼、轉 WebP）。
 *
 * 伺服器替別人抓網址就是 SSRF 的入口（打到 db:5432、redis、雲端 metadata 169.254.169.254），
 * 所以：
 *  - 只接受 http(s)、只連 80／443 埠；
 *  - **在建立連線的那一刻**檢查解析出來的 IP（undici Agent 的 connect.lookup）——
 *    只在 fetch 前查一次 DNS 擋不住 DNS rebinding：攻擊者的網域第一次解析回公網、
 *    真正連線時改回 127.0.0.1。IP 直接寫在網址裡的不會經過 lookup，另外先檢查；
 *  - 轉址手動跟、每一跳都重新走上面的檢查，最多 3 跳；
 *  - 大小邊讀邊算，超過 MAX_UPLOAD_BYTES 立刻斷線，不信任 Content-Length；
 *  - 下載下來的位元組還要能被 sharp 解成圖片才會存檔，回應內容不會回傳給呼叫端。
 */

const FETCH_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 3
const ALLOWED_PORTS = new Set(['', '80', '443'])

// IPv4 與 IPv6 分兩個清單：Node 的 BlockList 會把 IPv4 位址拿去比對 ::ffff:0:0/96 這類
// IPv6 規則，放在同一個清單裡，一條 mapped 規則就會把所有 IPv4 都擋掉。
const blockedV4 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], // 「這台機器」
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local，含雲端 metadata
  ['172.16.0.0', 12], // 含 docker 預設網段
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(net, prefix, 'ipv4')
}

const blockedV6 = new BlockList()
for (const [net, prefix] of [
  ['::', 96], // 未指定、loopback、舊式 IPv4-compatible
  ['64:ff9b::', 96], // NAT64，可以包一個內網 IPv4
  ['2002::', 16], // 6to4，同上
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedV6.addSubnet(net, prefix, 'ipv6')
}

/** IPv4-mapped（::ffff:a.b.c.d 或 ::ffff:7f00:1）取出裡面的 IPv4，其他回 null */
function mappedIPv4(ipv6: string): string | null {
  // 先讓 URL 正規化成最短寫法，0:0:0:0:0:ffff:7f00:1 這類變體也會變成 ::ffff:7f00:1
  const canonical = new URL(`http://[${ipv6}]`).hostname.slice(1, -1).toLowerCase()
  if (!canonical.startsWith('::ffff:')) return null
  const rest = canonical.slice('::ffff:'.length)
  if (isIP(rest) === 4) return rest
  const groups = rest.split(':')
  if (groups.length !== 2) return null
  const [hi, lo] = groups.map((g) => Number.parseInt(g, 16))
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return blockedV4.check(address, 'ipv4')
  if (family === 6) {
    const v4 = mappedIPv4(address)
    return v4 ? blockedV4.check(v4, 'ipv4') : blockedV6.check(address, 'ipv6')
  }
  return true
}

class BlockedAddressError extends Error {
  readonly code = 'EBLOCKED'
  constructor() {
    super('不能從內網或本機位址下載')
  }
}

/** 連線當下的 DNS 解析：任何一個結果落在內網就整個拒絕 */
const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 4)
    if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
      return callback(new BlockedAddressError(), '', 4)
    }
    if (options.all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addresses)
    callback(null, addresses[0].address, addresses[0].family)
  })
}

const agent = new Agent({ connect: { lookup: safeLookup } })

function assertAllowedUrl(url: URL): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('只接受 http(s) 網址')
  if (!ALLOWED_PORTS.has(url.port)) throw new Error('只接受 80／443 埠')
  // IP 直接寫在網址裡不會經過 lookup，要在這裡擋
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && isBlockedAddress(host)) throw new BlockedAddressError()
  if (host === 'localhost' || host.endsWith('.localhost')) throw new BlockedAddressError()
}

async function readCapped(res: Response): Promise<Buffer> {
  const tooBig = `圖片超過 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`
  if (Number(res.headers.get('content-length') ?? 0) > MAX_UPLOAD_BYTES) throw new Error(tooBig)
  if (!res.body) throw new Error('沒有內容')

  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_UPLOAD_BYTES) {
      await reader.cancel()
      throw new Error(tooBig)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** fetch 失敗時真正的原因在 cause 裡（例如我們的 BlockedAddressError） */
function describe(error: unknown): string {
  const cause = (error as { cause?: unknown })?.cause
  if (cause instanceof BlockedAddressError) return cause.message
  if (error instanceof BlockedAddressError) return error.message
  if ((error as Error)?.name === 'TimeoutError') return '下載逾時'
  if (cause instanceof Error) return `下載失敗（${(cause as { code?: string }).code ?? cause.message}）`
  return (error as Error)?.message ?? String(error)
}

export async function downloadImage(rawUrl: string): Promise<File> {
  let url = new URL(rawUrl)
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      assertAllowedUrl(url)
      const res = await fetch(url, { redirect: 'manual', signal, dispatcher: agent })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await res.body?.cancel()
        if (!location) throw new Error(`HTTP ${res.status} 沒有 Location`)
        url = new URL(location, url)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error(`HTTP ${res.status}`)
      }

      const data = await readCapped(res)
      // 檔名放原始網址：saveProductImages 解不開時回報的 filename 就是這個，AI 才知道是哪一張
      return new File([new Uint8Array(data)], rawUrl)
    }
  } catch (error) {
    throw new Error(describe(error))
  }
  throw new Error('轉址次數太多')
}

/**
 * 一張一張下載、下載完立刻存檔再抓下一張（不並行、不先全部抓完）：
 * 一次最多 10 張、每張 6 MB，全部留在記憶體裡單一請求就吃 60 MB，
 * 幾個請求疊起來就能把 1 GB 的 web 容器打掛。單張失敗不影響其他張。
 */
export async function saveImagesFromUrls(
  productId: string,
  urls: string[],
): Promise<{ saved: SavedImage[]; failed: UploadFailure[] }> {
  const saved: SavedImage[] = []
  const failed: UploadFailure[] = []
  for (const url of urls) {
    try {
      const result = await saveProductImages(productId, [await downloadImage(url)])
      saved.push(...result.saved)
      failed.push(...result.failed)
    } catch (error) {
      failed.push({ filename: url, reason: (error as Error).message })
    }
  }
  return { saved, failed }
}
