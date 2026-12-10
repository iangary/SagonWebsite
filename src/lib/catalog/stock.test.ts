import { describe, expect, it } from 'vitest'
import { acceptsPreorder, isPurchasable, maxLineQty } from './stock'

const v = (over: Partial<Parameters<typeof maxLineQty>[0]> = {}) => ({
  stock: 0,
  reservedStock: 0,
  preorderEnabled: false,
  preorderQuota: null as number | null,
  ...over,
})

describe('maxLineQty', () => {
  it('沒開預購：上限就是可售量', () => {
    expect(maxLineQty(v({ stock: 5, reservedStock: 2 }))).toBe(3)
    expect(maxLineQty(v())).toBe(0)
  })

  it('開預購、名額不限：99', () => {
    expect(maxLineQty(v({ preorderEnabled: true }))).toBe(99)
  })

  it('整行轉預購，所以是現貨與名額取大，不是相加', () => {
    expect(maxLineQty(v({ stock: 2, preorderEnabled: true, preorderQuota: 5 }))).toBe(5)
    expect(maxLineQty(v({ stock: 4, preorderEnabled: true, preorderQuota: 1 }))).toBe(4)
  })

  it('名額用完：退回只賣現貨', () => {
    expect(maxLineQty(v({ preorderEnabled: true, preorderQuota: 0 }))).toBe(0)
  })
})

describe('acceptsPreorder / isPurchasable', () => {
  it('名額 0 視同沒開預購，商品顯示售完', () => {
    const exhausted = v({ preorderEnabled: true, preorderQuota: 0 })
    expect(acceptsPreorder(exhausted)).toBe(false)
    expect(isPurchasable({ variants: [{ ...exhausted, isActive: true }] })).toBe(false)
  })

  it('還有名額就能買', () => {
    const open = v({ preorderEnabled: true, preorderQuota: 1 })
    expect(isPurchasable({ variants: [{ ...open, isActive: true }] })).toBe(true)
  })
})
