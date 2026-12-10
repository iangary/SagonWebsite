import { describe, expect, it } from 'vitest'
import { categoryKeyOfZh, parseCopyFile, readTable } from './import-product-pack'

describe('parseCopyFile', () => {
  it('依四個段落標題切開，去掉 BOM 與前後空行', () => {
    const text = [
      '﻿蝦皮商品名稱',
      '【現貨】SAGAN莎岡選品店｜ULLALA韓國睡衣 Tia 睡衣套裝｜靛藍色 26F',
      '',
      '蝦皮分類',
      '女生衣著 > 睡衣 / 居家服 > 居家服',
      '',
      '蝦皮規格選項',
      '26307WPLLN',
      '',
      '商品文案',
      '商品摘要｜Product Summary',
      '',
      '靛藍色底布上，',
      '',
    ].join('\r\n')
    expect(parseCopyFile(text)).toEqual({
      蝦皮商品名稱: '【現貨】SAGAN莎岡選品店｜ULLALA韓國睡衣 Tia 睡衣套裝｜靛藍色 26F',
      蝦皮分類: '女生衣著 > 睡衣 / 居家服 > 居家服',
      蝦皮規格選項: '26307WPLLN',
      商品文案: '商品摘要｜Product Summary\n\n靛藍色底布上，',
    })
  })

  it('沒有規格選項段落時就不給', () => {
    const out = parseCopyFile('蝦皮商品名稱\nA\n\n商品文案\nB')
    expect(out['蝦皮規格選項']).toBeUndefined()
    expect(out['商品文案']).toBe('B')
  })
})

describe('categoryKeyOfZh', () => {
  it.each([
    ['女生衣著 > 睡衣 / 居家服 > 居家服', 'pajamas'],
    ['女生衣著 > 睡衣 / 居家服 > 睡衣洋裝', 'nightdresses'],
    ['居家生活 > 浴室 > 毛巾、浴袍 > 浴袍', 'robes'],
    ['男生衣著 > 睡衣', 'men'],
    ['女生衣著 > 上衣', 'womenswear'],
    ['居家生活 > 寢具', 'home'],
  ])('%s → %s', (zh, key) => {
    expect(categoryKeyOfZh(zh)).toBe(key)
  })
})

describe('readTable', () => {
  const cell = (text: string, link: string | null = null) => ({ text, link })
  const sheet = new Map([
    ['B2', cell('標題')],
    ['B8', cell('款式')],
    ['C8', cell('蝦皮商品 ID')],
    ['B9', cell('Tia 靛藍色')],
    ['C9', cell('45170032218', 'https://seller.shopee.tw/portal/product/45170032218')],
    ['B10', cell('Avril 鼠尾草綠')],
    ['C10', cell('44871734474')],
    ['B12', cell('空一列之後的不算')],
  ])

  it('從表頭那列往下讀到空列，連同超連結', () => {
    const rows = readTable(sheet, '款式')
    expect(rows).toHaveLength(2)
    expect(rows[0]['款式'].text).toBe('Tia 靛藍色')
    expect(rows[0]['蝦皮商品 ID'].link).toBe('https://seller.shopee.tw/portal/product/45170032218')
    expect(rows[1]['蝦皮商品 ID'].text).toBe('44871734474')
  })

  it('找不到表頭就報錯', () => {
    expect(() => readTable(sheet, '不存在')).toThrow('找不到表頭')
  })
})
