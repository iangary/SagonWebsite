import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', async () => (await import('./mocks')).authMockModule())
vi.mock('next/cache', async () => (await import('./mocks')).nextCacheMockModule())
vi.mock('next/headers', async () => (await import('./mocks')).nextHeadersMockModule())

import { db } from '@/lib/db'
import { createCoupon, type CouponFormState } from '@/app/admin/coupons/actions'
import { createTestUser } from '../factories'
import { mockAuthUser, resetCookieJar } from './mocks'

/**
 * 後台新增折扣碼。重點在表單送進來的原始 FormData：
 * 免運時金額欄位是 disabled，瀏覽器根本不會送出 `value`。
 */

const EMPTY: CouponFormState = { ok: false }

function formDataFrom(entries: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [key, value] of Object.entries(entries)) fd.append(key, value)
  return fd
}

const BASE = { minSubtotal: '0', perUserLimit: '1' }

beforeEach(async () => {
  resetCookieJar()
  const admin = await createTestUser({ role: 'ADMIN' })
  mockAuthUser({ id: admin.id, role: 'ADMIN' })
})

describe('createCoupon', () => {
  it('免運：沒有 value 欄位（disabled 不會送出）也能建立，金額存 0', async () => {
    const state = await createCoupon(EMPTY, formDataFrom({ ...BASE, code: 'FREESHIP', type: 'FREE_SHIPPING' }))

    expect(state).toMatchObject({ ok: true })
    const coupon = await db.coupon.findUniqueOrThrow({ where: { code: 'FREESHIP' } })
    expect(coupon).toMatchObject({ type: 'FREE_SHIPPING', value: 0 })
  })

  it('免運：value 送空字串也一樣', async () => {
    const state = await createCoupon(
      EMPTY,
      formDataFrom({ ...BASE, code: 'FREESHIP2', type: 'FREE_SHIPPING', value: '' }),
    )
    expect(state).toMatchObject({ ok: true })
  })

  it('固定金額填 0 或留空：擋下並給中文訊息，不是 NaN', async () => {
    for (const value of ['0', '']) {
      const state = await createCoupon(EMPTY, formDataFrom({ ...BASE, code: 'ZERO', type: 'FIXED', value }))
      expect(state.ok).toBe(false)
      expect(state.fieldErrors?.value).toBe('折抵金額須大於 0')
    }
    expect(await db.coupon.count({ where: { code: 'ZERO' } })).toBe(0)
  })

  it('固定金額正常建立', async () => {
    const state = await createCoupon(EMPTY, formDataFrom({ ...BASE, code: 'MINUS150', type: 'FIXED', value: '150' }))
    expect(state).toMatchObject({ ok: true })
    expect(await db.coupon.findUniqueOrThrow({ where: { code: 'MINUS150' } })).toMatchObject({ value: 150 })
  })
})

describe('createCoupon — 總使用上限', () => {
  const FIXED = { ...BASE, type: 'FIXED', value: '100' }

  it('留空：不限次數（存 null）', async () => {
    const state = await createCoupon(EMPTY, formDataFrom({ ...FIXED, code: 'NOLIMIT', usageLimit: '' }))
    expect(state).toMatchObject({ ok: true })
    expect((await db.coupon.findUniqueOrThrow({ where: { code: 'NOLIMIT' } })).usageLimit).toBeNull()
  })

  it('正整數照存', async () => {
    const state = await createCoupon(EMPTY, formDataFrom({ ...FIXED, code: 'LIMIT50', usageLimit: '50' }))
    expect(state).toMatchObject({ ok: true })
    expect((await db.coupon.findUniqueOrThrow({ where: { code: 'LIMIT50' } })).usageLimit).toBe(50)
  })

  it('0、負數、小數、非數字都擋下，不建券', async () => {
    // 以前：0 → 一建好就「兌換完畢」；-5 原樣存；1.5 → 1；abc → 靜靜變成不限次數
    for (const [i, usageLimit] of ['0', '-5', '1.5', 'abc'].entries()) {
      const code = `BADLIMIT${i}`
      const state = await createCoupon(EMPTY, formDataFrom({ ...FIXED, code, usageLimit }))
      expect(state.ok, `usageLimit=${usageLimit}`).toBe(false)
      expect(state.fieldErrors?.usageLimit, `usageLimit=${usageLimit}`).toBeTruthy()
      expect(await db.coupon.count({ where: { code } })).toBe(0)
    }
  })
})

describe('createCoupon — 開始／結束日期（台北時間）', () => {
  const FIXED = { ...BASE, type: 'FIXED', value: '100' }

  it('開始日期從台北當天 00:00 起算、結束日期到台北當天 23:59:59', async () => {
    const state = await createCoupon(
      EMPTY,
      formDataFrom({ ...FIXED, code: 'ONEDAY', startsAt: '2026-12-20', endsAt: '2026-12-20' }),
    )
    expect(state).toMatchObject({ ok: true })
    const coupon = await db.coupon.findUniqueOrThrow({ where: { code: 'ONEDAY' } })
    // 台北 12/20 00:00 = UTC 12/19 16:00（以前存成 UTC 12/20 00:00，也就是台北早上 8 點）
    expect(coupon.startsAt?.toISOString()).toBe('2026-12-19T16:00:00.000Z')
    expect(coupon.endsAt?.toISOString()).toBe('2026-12-20T15:59:59.999Z')
  })

  it('格式不對的日期擋下，不會丟 Prisma 錯誤', async () => {
    const state = await createCoupon(EMPTY, formDataFrom({ ...FIXED, code: 'BADDATE', startsAt: 'not-a-date' }))
    expect(state.ok).toBe(false)
    expect(state.fieldErrors?.startsAt).toBe('日期格式不正確')
    expect(await db.coupon.count({ where: { code: 'BADDATE' } })).toBe(0)
  })

  it('結束早於開始：擋下', async () => {
    const state = await createCoupon(
      EMPTY,
      formDataFrom({ ...FIXED, code: 'BACKWARD', startsAt: '2026-12-21', endsAt: '2026-12-20' }),
    )
    expect(state.ok).toBe(false)
    expect(state.fieldErrors?.endsAt).toBe('結束日期不能早於開始日期')
  })
})
