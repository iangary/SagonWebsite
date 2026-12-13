'use client'

import { useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { Columns2, RectangleVertical } from 'lucide-react'
import { GRID_COLS_ATTR, GRID_COLS_STORAGE_KEY } from '@/lib/grid-cols'

/**
 * 手機版商品列表「一欄／兩欄」切換。
 *
 * 預設兩欄。選擇存在 localStorage；選一欄時寫 <html data-grid-cols="1">，
 * 商品格線用 CSS 變體 `one-up:` 吃這個屬性。
 * 不用 cookie 是為了不讓頁面因為讀 cookies() 變成動態渲染；
 * 首次繪製前由 layout 裡的 GRID_COLS_SCRIPT 把屬性補上，所以不會先閃兩欄再跳一欄。
 * 頁面上可能同時有好幾顆（首頁精選、新品），都訂閱同一個 <html> 屬性，按一顆其他的一起變。
 */
const STORAGE_KEY = GRID_COLS_STORAGE_KEY
const ATTR = GRID_COLS_ATTR

type Cols = '1' | '2'

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [ATTR] })
  return () => observer.disconnect()
}

const getSnapshot = (): Cols =>
  document.documentElement.getAttribute(ATTR) === '1' ? '1' : '2'

const getServerSnapshot = (): Cols => '2'

function setCols(cols: Cols) {
  if (cols === '1') document.documentElement.setAttribute(ATTR, '1')
  else document.documentElement.removeAttribute(ATTR)
  try {
    localStorage.setItem(STORAGE_KEY, cols)
  } catch {
    // 無痕模式等存不進去：這次瀏覽仍然有效，只是不會記住
  }
}

export function GridColsToggle({ className = '' }: { className?: string }) {
  const t = useTranslations('list')
  const cols = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  const options = [
    { value: '1' as const, label: t('gridOne'), Icon: RectangleVertical },
    { value: '2' as const, label: t('gridTwo'), Icon: Columns2 },
  ]

  return (
    <div role="group" aria-label={t('gridLayout')} className={`flex items-center gap-1 sm:hidden ${className}`}>
      {options.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={cols === value}
          aria-label={label}
          title={label}
          onClick={() => setCols(value)}
          className={`flex h-8 w-8 items-center justify-center rounded-card transition-colors ${
            cols === value ? 'text-ink-900' : 'text-taupe-400 hover:text-taupe-600'
          }`}
        >
          <Icon size={18} strokeWidth={1.5} />
        </button>
      ))}
    </div>
  )
}
