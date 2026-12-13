'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { audit } from '@/lib/audit'

export type CouponFormState = {
  ok: boolean
  message?: string
  error?: string
  fieldErrors?: Record<string, string>
}

/** <input type="date"> 送出的格式 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 後台填的日期一律當台北時間。`new Date('2026-12-20')` 會被當成 UTC 午夜，
 * 也就是台北早上 8 點 —— 半夜開跑的活動前 8 小時用不了。
 */
function taipeiStartOfDay(date: string): Date {
  return new Date(`${date}T00:00:00+08:00`)
}

function taipeiEndOfDay(date: string): Date {
  return new Date(`${date}T23:59:59.999+08:00`)
}

const schema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .min(3, '折扣碼至少 3 個字元')
      .max(24)
      .regex(/^[A-Z0-9_-]+$/, '折扣碼只能使用英數、底線與連字號'),
    description: z.string().trim().max(100).optional().default(''),
    type: z.enum(['PERCENT', 'FIXED', 'FREE_SHIPPING']),
    // 免運時欄位是 disabled，不會出現在 FormData 裡；空值當 0，交給下面依類型檢查
    value: z.preprocess(
      (v) => (v === undefined || v === '' ? 0 : v),
      z.coerce.number().int().min(0).max(1_000_000),
    ),
    minSubtotal: z.coerce.number().int().min(0).max(1_000_000),
    perUserLimit: z.coerce.number().int().min(1).max(100),
    // 留空代表不限；有填就必須是 1 以上的整數。
    // 以前直接 parseInt：0 會建出一張「一建好就兌換完畢」的券，abc 變成不限次數，-5 原樣存進去。
    usageLimit: z.preprocess(
      (v) => (v === undefined || v === '' ? undefined : v),
      z.coerce
        .number({ error: '總使用上限須為數字' })
        .int('總使用上限須為整數')
        .min(1, '總使用上限至少 1 次，留空代表不限')
        .max(1_000_000)
        .optional(),
    ),
    startsAt: z.union([z.literal(''), z.string().regex(DATE_RE, '日期格式不正確')]).optional().default(''),
    endsAt: z.union([z.literal(''), z.string().regex(DATE_RE, '日期格式不正確')]).optional().default(''),
  })
  .superRefine((data, ctx) => {
    if (data.type === 'PERCENT' && (data.value < 1 || data.value > 100)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: '百分比折扣須介於 1 到 100' })
    }
    if (data.type === 'FIXED' && data.value < 1) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: '折抵金額須大於 0' })
    }
    // 兩邊都是 YYYY-MM-DD，字串比較就是日期先後
    if (data.startsAt && data.endsAt && data.startsAt > data.endsAt) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: '結束日期不能早於開始日期' })
    }
  })

export async function createCoupon(
  _prev: CouponFormState,
  formData: FormData,
): Promise<CouponFormState> {
  const admin = await requireAdmin()

  const parsed = schema.safeParse(Object.fromEntries(formData.entries()))
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      fieldErrors[String(issue.path[0] ?? '_')] ??= issue.message
    }
    return { ok: false, fieldErrors }
  }

  const data = parsed.data

  const existing = await db.coupon.findUnique({ where: { code: data.code } })
  if (existing) return { ok: false, fieldErrors: { code: '這個折扣碼已經存在' } }

  const coupon = await db.coupon.create({
    data: {
      code: data.code,
      description: data.description || null,
      type: data.type,
      // 免運折扣碼不需要 value
      value: data.type === 'FREE_SHIPPING' ? 0 : data.value,
      minSubtotal: data.minSubtotal,
      perUserLimit: data.perUserLimit,
      usageLimit: data.usageLimit ?? null,
      // 填的是日期：開始補到當天 00:00、結束補到當天 23:59:59（台北時間）
      startsAt: data.startsAt ? taipeiStartOfDay(data.startsAt) : null,
      endsAt: data.endsAt ? taipeiEndOfDay(data.endsAt) : null,
    },
  })

  await audit({
    userId: admin.id,
    action: 'coupon.create',
    entity: 'Coupon',
    entityId: coupon.id,
    after: data,
  })

  revalidatePath('/admin/coupons')
  return { ok: true, message: `折扣碼 ${coupon.code} 已建立` }
}

export async function toggleCoupon(
  couponId: string,
  isActive: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const admin = await requireAdmin()

  try {
    await db.coupon.update({ where: { id: couponId }, data: { isActive } })
    await audit({
      userId: admin.id,
      action: isActive ? 'coupon.enable' : 'coupon.disable',
      entity: 'Coupon',
      entityId: couponId,
    })
    revalidatePath('/admin/coupons')
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}
