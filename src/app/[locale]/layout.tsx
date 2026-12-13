import type { Metadata } from 'next'
import { Cormorant_Garamond, Inter, Noto_Sans_TC, Noto_Serif_TC } from 'next/font/google'
import { notFound } from 'next/navigation'
import { NextIntlClientProvider, hasLocale } from 'next-intl'
import { getTranslations, setRequestLocale } from 'next-intl/server'
import { SessionProvider } from 'next-auth/react'

import { routing } from '@/i18n/routing'
import { OG_LOCALES, defaultLocale, toLocale } from '@/i18n/config'
import { shopName } from '@/lib/shop-config'
import { serializeJsonLd, siteJsonLd, siteUrl } from '@/lib/seo/structured-data'
import { SiteHeader } from '@/components/layout/site-header'
import { SiteFooter } from '@/components/layout/site-footer'
import { ToastProvider } from '@/components/ui/toast'
import { CartCountProvider } from '@/components/cart/cart-count-provider'
import { GoogleAnalytics } from '@/components/analytics/google-analytics'
import { GRID_COLS_SCRIPT } from '@/lib/grid-cols'
import '@/styles/globals.css'

/*
 * 自架 Noto TC 字體，不再賭訪客系統有沒有裝（Windows 沒有 Noto Serif TC，
 * 標題會整個退回 Georgia）。CJK 字體會被切成上百個 unicode-range 分片，
 * preload 全部分片反而拖慢首屏，所以關掉 preload，讓瀏覽器按需載入。
 */
const serifDisplay = Noto_Serif_TC({
  weight: ['400', '500', '600'],
  variable: '--font-noto-serif-tc',
  display: 'swap',
  preload: false,
})
const sansBody = Noto_Sans_TC({
  weight: ['400', '500', '700'],
  variable: '--font-noto-sans-tc',
  display: 'swap',
  preload: false,
})

/*
 * 拉丁字體只有 latin 子集，檔案小，照常 preload。
 * Inter 排在內文字體堆疊最前面（英文與價格數字），Cormorant 只給 font-display 這個 utility 用
 * （品牌名、Hero 眉標、跑馬燈）。見 globals.css 的 @theme。
 */
const latinSans = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
})
const latinDisplay = Cormorant_Garamond({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  style: ['normal', 'italic'],
  variable: '--font-cormorant',
  display: 'swap',
})

/**
 * 刻意不提供 generateStaticParams。
 *
 * 每一頁都含有 SiteHeader，而 header 的分類導覽需要查資料庫；
 * 容器建置階段沒有資料庫，硬要在建置時預渲染只會失敗，就算改成
 * 容錯回空陣列，也會把「沒有分類」的 HTML 烤進去，之後靠 ISR 才慢慢修正。
 *
 * 拿掉之後，頁面改成第一次被請求時才產生，並依各頁的 revalidate 快取，
 * 內容從第一位訪客開始就是正確的。
 */

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'home' })
  const tCommon = await getTranslations({ locale, namespace: 'common' })

  const title = shopName(locale)
  return {
    /*
     * 走已驗證的 env.APP_URL，不要用裸 process.env。
     *
     * 原本是 `process.env.APP_URL ?? 'http://localhost:3000'` —— 部署漏設時
     * 全站的 canonical 與 OG 圖會靜靜指向 localhost，站台其他部分完全正常、
     * 不會有任何錯誤訊息，只有搜尋引擎那邊壞掉。改讀 env 之後，
     * zod schema 會在容器啟動時就擋下來（同 CLAUDE.md 的 AUTH_URL 那格）。
     */
    metadataBase: new URL(siteUrl()),
    title: { default: title, template: `%s${tCommon('titleSeparator')}${title}` },
    description: t('heroSubtitle'),
    openGraph: {
      type: 'website',
      siteName: title,
      title,
      description: t('heroSubtitle'),
      locale: OG_LOCALES[toLocale(locale) ?? defaultLocale],
    },
    // 不列 languages：localePrefix 是 never，所有語系共用同一組網址，
    // 沒有「某語系版的網址」可以指（見 i18n/routing.ts）
    alternates: { canonical: '/' },
  }
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ locale: string }>
}) {
  const { locale } = await params
  if (!hasLocale(routing.locales, locale)) notFound()

  // 讓靜態渲染的頁面也能拿到正確語系
  setRequestLocale(locale)

  return (
    <html
      lang={locale}
      suppressHydrationWarning
      className={`${serifDisplay.variable} ${sansBody.variable} ${latinSans.variable} ${latinDisplay.variable}`}
    >
      <body className="flex min-h-screen flex-col">
        {/* 在任何內容繪製前套用客人選的手機商品欄數，避免先閃兩欄再跳一欄 */}
        <script dangerouslySetInnerHTML={{ __html: GRID_COLS_SCRIPT }} />
        {/*
          全站的品牌身分（Organization + WebSite）。放在 layout 輸出一次即可，
          各頁自己的 Product／BreadcrumbList／FAQPage 是另外掛的，互不衝突。
        */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(siteJsonLd(locale)) }}
        />
        <NextIntlClientProvider>
          <SessionProvider>
            <ToastProvider>
              <CartCountProvider>
                <SiteHeader />
                <main className="flex-1">{children}</main>
                <SiteFooter />
              </CartCountProvider>
            </ToastProvider>
          </SessionProvider>
        </NextIntlClientProvider>
        <GoogleAnalytics />
      </body>
    </html>
  )
}
