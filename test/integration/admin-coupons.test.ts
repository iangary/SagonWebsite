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
