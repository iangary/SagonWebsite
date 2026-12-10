import 'server-only'
import { NextResponse } from 'next/server'
import type { z } from 'zod'
import { env } from '@/lib/env'
import { clientIp, consumeRateLimit, peekRateLimit, recordRateLimitHit } from '@/lib/rate-limit'
import { matchApiKey, parseApiKeys, presentedKey } from './keys'

/**
 * 商品 API 共用的驗證與回應格式。
 *
 * 回應一律是 JSON：成功 `{ ok: true, ... }`，失敗 `{ ok: false, error: { code, message, details? } }`。
 * code 是給 AI 判斷要不要重試的穩定字串，message 是給人看的中文。
 *
 * proxy.ts 的 matcher 排除了 /api，這裡的驗證是唯一一道門。
 */

const keys = parseApiKeys(env.PRODUCT_API_KEYS)

/** 同一個 IP 15 分鐘內驗證失敗超過這個次數就先擋掉，免得被拿來慢慢猜 */
const AUTH_FAILURES_PER_IP = 20
const AUTH_WINDOW_SECONDS = 15 * 60

/**
 * 每把金鑰的用量上限（10 分鐘視窗）。正常使用遠低於此；
 * 金鑰外洩或呼叫端的 AI 陷入迴圈時，至少不會無限制地灌資料、下載圖片。
 */
const REQUESTS_PER_CLIENT = 300
const CREATES_PER_CLIENT = 60
const CLIENT_WINDOW_SECONDS = 10 * 60

/** JSON body 上限。描述 HTML 上限 10 萬字，加上其他欄位 1 MB 綽綽有餘 */
const MAX_BODY_BYTES = 1024 * 1024

export type ApiErrorCode =
  | 'unauthorized'
  | 'rate_limited'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'stock_conflict'
  | 'internal_error'

const STATUS: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  rate_limited: 429,
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  stock_conflict: 409,
  internal_error: 500,
}

const NO_STORE = { 'Cache-Control': 'no-store' }

export function apiOk(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json({ ok: true, ...body }, { status, headers: NO_STORE })
}

export function apiError(
  code: ApiErrorCode,
  message: string,
  details?: unknown,
  headers?: Record<string, string>,
): NextResponse {
  return NextResponse.json(
    { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } },
    { status: STATUS[code], headers: { ...NO_STORE, ...headers } },
  )
}

/** zod 錯誤轉成 AI 讀得懂的「哪個欄位、什麼問題」清單 */
export function zodDetails(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || '(root)',
    message: issue.message,
  }))
}

/**
 * 驗證金鑰。成功回傳呼叫端名稱（寫進稽核紀錄），失敗回傳可直接 return 的錯誤回應。
 */
export async function authenticate(
  req: Request,
): Promise<{ client: string } | { response: NextResponse }> {
  const ipKey = `product-api:auth:${clientIp(req.headers)}`

  const limited = await peekRateLimit(ipKey, AUTH_FAILURES_PER_IP)
  if (!limited.ok) {
    return {
      response: apiError('rate_limited', '驗證失敗次數太多，請稍後再試', undefined, {
        'Retry-After': String(limited.retryAfterSeconds),
      }),
    }
  }

  const client = matchApiKey(keys, presentedKey(req.headers))
  if (!client) {
    await recordRateLimitHit(ipKey, AUTH_WINDOW_SECONDS)
    if (keys.length === 0) console.warn('[product-api] 收到請求，但 PRODUCT_API_KEYS 沒有設定')
    // 不分「沒設定」與「金鑰錯」，免得對外透露 API 的設定狀態
    return { response: apiError('unauthorized', '缺少或錯誤的 API 金鑰，請用 Authorization: Bearer <金鑰>') }
  }

  const usage = await consumeRateLimit(
    `product-api:client:${client}`,
    REQUESTS_PER_CLIENT,
    CLIENT_WINDOW_SECONDS,
  )
  if (!usage.ok) return { response: rateLimited(usage.retryAfterSeconds) }

  return { client }
}

function rateLimited(retryAfterSeconds: number): NextResponse {
  return apiError('rate_limited', '請求太頻繁，請稍後再試', undefined, {
    'Retry-After': String(retryAfterSeconds),
  })
}

/** 上架（會下載圖片、比較重）另外再算一次額度 */
export async function limitCreates(client: string): Promise<NextResponse | null> {
  const result = await consumeRateLimit(
    `product-api:create:${client}`,
    CREATES_PER_CLIENT,
    CLIENT_WINDOW_SECONDS,
  )
  return result.ok ? null : rateLimited(result.retryAfterSeconds)
}

/**
 * 讀 JSON body，邊讀邊算大小，超過 MAX_BODY_BYTES 就停（不信任 Content-Length）。
 * 回傳 { error } 時直接 return 給呼叫端。
 */
export async function readJson(req: Request): Promise<{ data: unknown } | { error: NextResponse }> {
  const tooLarge = () => ({
    error: apiError('invalid_request', `body 超過 ${MAX_BODY_BYTES / 1024} KB`),
  })
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return tooLarge()
  if (!req.body) return { error: apiError('invalid_request', 'body 必須是 JSON') }

  const chunks: Uint8Array[] = []
  let total = 0
  const reader = req.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      return tooLarge()
    }
    chunks.push(value)
  }

  try {
    return { data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { error: apiError('invalid_request', 'body 必須是 JSON') }
  }
}
