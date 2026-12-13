import { test, expect, type Page } from '@playwright/test'
import { loginAsAdmin } from './helpers/admin'
import {
  addFirstProductToCart,
  choosePayment,
  fillContact,
  fillHomeAddress,
  registerNewMember,
  submitAndCaptureOrderNo,
} from './helpers/checkout'

/**
 * 折扣碼從後台建立 → 購物車套用 → 結帳頁 → 訂單，三處金額必須一致。
 *
 * 以前結帳頁的「應付金額」完全沒算折扣碼（只寫「結帳時計算」），
 * 購物車顯示 NT$2,250、結帳頁卻寫 NT$2,500；折扣讓金額掉到免運門檻以下時，
 * 結帳頁寫免運、實際卻收運費。
 */

/** 「NT$2,250」→ 2250 */
function amountOf(text: string): number {
  return Number(text.replace(/[^\d]/g, ''))
}

async function createCouponInAdmin(
  page: Page,
  opts: { code: string; percent: number; minSubtotal?: number },
): Promise<void> {
  await loginAsAdmin(page)
  await page.goto('/admin/coupons')
  await page.getByRole('button', { name: '新增折扣碼' }).click()
  await page.locator('#code').fill(opts.code)
  await page.locator('#type').selectOption('PERCENT')
  await page.locator('#value').fill(String(opts.percent))
  if (opts.minSubtotal) await page.locator('#minSubtotal').fill(String(opts.minSubtotal))
  await page.getByRole('button', { name: '建立', exact: true }).click()
  await expect(page.getByText(`折扣碼 ${opts.code} 已建立`)).toBeVisible()
  // 換成新會員之前把管理員的 session 清掉
  await page.context().clearCookies()
}

async function applyCouponInCart(page: Page, code: string): Promise<void> {
  await page.goto('/cart')
  await page.locator('#coupon').fill(code)
  await page.getByRole('button', { name: '套用' }).click()
  await expect(page.getByText(`已套用「${code}」`)).toBeVisible()
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Date.now().toString(36).toUpperCase()}`
}

test.describe('結帳頁的折扣碼', () => {
  test.describe.configure({ timeout: 240_000 })

  test('購物車、結帳頁、訂單三處的金額一致', async ({ page }) => {
    const code = uniqueCode('E2E10')
    await createCouponInAdmin(page, { code, percent: 10 })

    await registerNewMember(page)
    await addFirstProductToCart(page)
    await applyCouponInCart(page, code)

    const cartTotal = amountOf(
      await page.locator('div:has(> dt:text-is("總計")) > dd').innerText(),
    )
    const cartDiscount = amountOf(
      await page.locator('div:has(> dt:text-is("折扣")) > dd').innerText(),
    )
    expect(cartDiscount).toBeGreaterThan(0)

    await page.goto('/checkout')
    await fillContact(page)
    await fillHomeAddress(page)
    await choosePayment(page, 'Credit')

    // 結帳頁要列出折扣那一行，應付金額要等於購物車的總計
    const discountRow = page.locator(`div:has(> dt:text-is("折扣碼 ${code}")) > dd`)
    await expect(discountRow).toBeVisible()
    expect(amountOf(await discountRow.innerText())).toBe(cartDiscount)
    const amountDue = page.locator('div:has(> span:text-is("應付金額")) > span').last()
    expect(amountOf(await amountDue.innerText())).toBe(cartTotal)

    const orderNo = await submitAndCaptureOrderNo(page)
    await page.goto(`/checkout/result?orderNo=${orderNo}`)
    const orderTotal = page.locator('div:has(> dt:text-is("總計")) > dd')
    await expect(orderTotal).toBeVisible()
    expect(amountOf(await orderTotal.innerText())).toBe(cartTotal)
  })

  test('折扣碼不符條件：結帳頁先說明原因並提供回購物車的連結', async ({ page }) => {
    const code = uniqueCode('E2EMIN')
    await createCouponInAdmin(page, { code, percent: 10, minSubtotal: 999_999 })

    await registerNewMember(page)
    await addFirstProductToCart(page)
    await page.goto('/cart')
    await page.locator('#coupon').fill(code)
    await page.getByRole('button', { name: '套用' }).click()
    await expect(page.getByText('消費滿 NT$999,999 才能使用這張折扣碼')).toBeVisible()

    await page.goto('/checkout')
    const alert = page.getByRole('alert').filter({ hasText: `折扣碼 ${code} 無法使用` })
    await expect(alert).toContainText('消費滿 NT$999,999 才能使用這張折扣碼')
    await expect(alert.getByRole('link', { name: '回購物車修改折扣碼' })).toHaveAttribute(
      'href',
      '/cart',
    )
    // 不能用的券不折抵
    await expect(page.locator('div:has(> dt:text-is("折扣碼 ' + code + '"))')).toHaveCount(0)
  })
})
