import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * 商品 API 的金鑰。
 *
 * 環境變數 `PRODUCT_API_KEYS` 是逗號分隔的 `名稱:金鑰`，例如
 * `claude:3f9c…,inventory-bot:a81d…`。名稱寫進稽核紀錄，事後查得出是哪個 AI 改的；
 * 每個呼叫端給一把，要停用某個 AI 只要拿掉它那一段再重建容器。
 *
 * 這個模組刻意不 import `server-only` 或 env：env.ts 載入時要拿它來驗證格式。
 */

/** 金鑰最短長度。`openssl rand -hex 32` 產生的是 64 字元。 */
export const MIN_KEY_LENGTH = 32

export type ApiKey = { name: string; digest: Buffer }

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** 解析 `名稱:金鑰,名稱:金鑰`。格式錯誤直接丟錯 —— 啟動時就該發現，而不是等 AI 打不進來。 */
export function parseApiKeys(raw: string): ApiKey[] {
  const keys: ApiKey[] = []
  const names = new Set<string>()

  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const colon = entry.indexOf(':')
    if (colon <= 0) throw new Error('每一段都要是「名稱:金鑰」')
    const name = entry.slice(0, colon).trim()
    const secret = entry.slice(colon + 1).trim()

    if (!/^[\w.-]{1,40}$/.test(name)) throw new Error(`名稱「${name}」只能用英數、底線、點、連字號`)
    if (names.has(name)) throw new Error(`名稱「${name}」重複了`)
    if (!/^[!-~]+$/.test(secret)) throw new Error(`「${name}」的金鑰只能用可見的 ASCII 字元，不能有空白`)
    if (secret.length < MIN_KEY_LENGTH) {
      throw new Error(`「${name}」的金鑰太短，至少 ${MIN_KEY_LENGTH} 字元（用 openssl rand -hex 32 產生）`)
    }

    names.add(name)
    keys.push({ name, digest: sha256(secret) })
  }
  return keys
}

/**
 * 比對 Authorization 標頭裡的金鑰，回傳呼叫端名稱；對不上回 null。
 * 先各自雜湊成等長的 32 bytes 再用 timingSafeEqual，長度不同也不會從耗時洩漏。
 * 每把都比過一遍、不提早 return，讓耗時與「對到第幾把」無關。
 */
export function matchApiKey(keys: ApiKey[], presented: string | null | undefined): string | null {
  if (!presented) return null
  const digest = sha256(presented)
  let matched: string | null = null
  for (const key of keys) {
    if (timingSafeEqual(key.digest, digest) && matched === null) matched = key.name
  }
  return matched
}

/**
 * 從 `Authorization: Bearer xxx` 取出金鑰。
 *
 * 刻意**只**收 Authorization：Caddy 的 access log 預設會遮掉 Authorization／Cookie，
 * 但 X-API-Key 這類自訂標頭會原文寫進 log。也不收網址參數（?key=），
 * 網址會進 log、瀏覽器歷史與 Referer。
 */
export function presentedKey(headers: Headers): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(headers.get('authorization') ?? '')
  return match ? match[1] : null
}
