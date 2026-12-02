import { describe, expect, it } from 'vitest'
import {
  approvedBrands,
  colorOf,
  htmlToText,
  materialOf,
  pinkoiLength,
  pinkoiName,
  planListing,
  rowsXml,
  splitVariantName,
} from './export-pinkoi'
import type { ShopeeProduct } from './import-shopee'
import { pickGallery } from './pinkoi-gallery'

describe('Pinkoi 商品名稱', () => {
  it('中文算 2、英數算 1（與 Pinkoi 後台的計數一致）', () => {
    expect(pinkoiLength('LUNALUZ 韓國睡衣 Courtney 純棉條紋蕾絲睡衣套裝  粉色 26F')).toBe(56)
  })

  it('拿掉【現貨】前綴、「店｜」「自留推薦｜」，｜換成空白', () => {
    expect(pinkoiName('【現貨】 店｜自留推薦｜LUNALUZ 天絲刺長版睡衣洋裝｜淡霧藍')).toBe('LUNALUZ 天絲刺長版睡衣洋裝 淡霧藍')
    expect(pinkoiName('【現貨】SAGAN莎岡選品店｜BALCONY 圍巾小熊外套式睡衣套裝')).toBe('BALCONY 圍巾小熊外套式睡衣套裝')
  })

  it('品牌名藏在【】前綴裡的，補回開頭', () => {
    expect(pinkoiName('【預購｜LUNALUZ 台灣經銷】米色有機棉/白色純棉蕾絲睡衣', 60, 'LUNALUZ')).toBe(
      'LUNALUZ 米色有機棉 白色純棉蕾絲睡衣',
    )
    expect(pinkoiName('【現貨】ULLALA韓國睡衣 Puti 套裝', 60, 'ULLALA')).toBe('ULLALA韓國睡衣 Puti 套裝')
  })

  it('Pinkoi 不收的符號換成空白', () => {
    expect(pinkoiName('LUNALUZ Merry Bear 柔絨針織睡衣套裝｜粉色／藍色 26F')).toBe('LUNALUZ Merry Bear 柔絨針織睡衣套裝 粉色 藍色 26F')
    expect(pinkoiName('ULLALA 睡衣套裝（送髮圈）')).toBe('ULLALA 睡衣套裝 送髮圈')
    expect(pinkoiName('【現貨】】ULLALA韓國睡衣 Emilio 套裝｜卡其色 26F')).toBe('ULLALA韓國睡衣 Emilio 套裝 卡其色 26F')
  })

  it('太長先刪「韓國睡衣」，還是太長再從尾巴刪詞', () => {
    const long = '【預購】LUNALUZ 韓國睡衣 Elvrin 碎花羊羔絨蕾絲套裝｜粉色 26F 冬季限定款式加長版本'
    const name = pinkoiName(long)
    expect(pinkoiLength(name)).toBeLessThanOrEqual(60)
    expect(name).not.toContain('韓國睡衣')
    expect(name.startsWith('LUNALUZ Elvrin')).toBe(true)
  })
})

describe('描述與規格', () => {
  it('HTML 轉純文字：圖片拿掉、<br> 換行、段落空一行、實體字元還原', () => {
    expect(htmlToText('<p>第一行<br>第二行</p>\n<p><img src="/a.webp" alt="x"></p><p>A &amp; B&#65372;C</p>')).toBe(
      '第一行\n第二行\n\nA & B｜C',
    )
  })

  it('規格名稱裡的原廠貨號拆到商品貨號', () => {
    const ok = (code: string | null, label: string | null, soldOut = false) => ({ code, label, soldOut })
    expect(splitVariantName('26-06231粉色')).toEqual(ok('26-06231', '粉色'))
    expect(splitVariantName('25-05131 海軍藍')).toEqual(ok('25-05131', '海軍藍'))
    expect(splitVariantName('海軍藍23-07931')).toEqual(ok('23-07931', '海軍藍'))
    expect(splitVariantName('B26235WPSLN【L】')).toEqual(ok('B26235WPSLN', 'L'))
    expect(splitVariantName('26288WPLLN-B')).toEqual(ok('26288WPLLN-B', null))
    expect(splitVariantName('紫色斷貨')).toEqual(ok(null, '紫色', true))
    expect(splitVariantName('藍 ⛔')).toEqual(ok(null, '藍', true))
    expect(splitVariantName('冬夜藍 Navy')).toEqual(ok(null, '冬夜藍 Navy'))
    expect(splitVariantName('單一規格')).toEqual(ok(null, null))
  })

  it('材質看描述的材質段落，沒有就看名稱', () => {
    expect(materialOf('X', '材質｜Fabric\n100% Cotton')).toBe('棉．麻')
    expect(materialOf('X', '材質｜聚酯纖維 100%')).toBe('聚酯纖維')
    expect(materialOf('LUNALUZ 天絲睡衣洋裝', '很好穿')).toBe('其他人造纖維')
    expect(materialOf('X', '沒寫')).toBe('棉．麻')
  })

  it('顏色看名稱最後一段', () => {
    expect(colorOf('ULLALA 睡衣套裝｜寬肩帶霧藍 26S')).toBe('藍色')
    expect(colorOf('MMOM韓國睡衣 米色色塊套裝')).toBe('卡其色')
    expect(colorOf('LUNALUZ 晨光呢喃')).toBeNull()
  })
})

const product = (over: Partial<ShopeeProduct> = {}): ShopeeProduct =>
  ({
    sourceId: '123',
    sourceUrl: '',
    rawName: '',
    name: '【現貨】ULLALA韓國睡衣 Puti 套裝｜奶油黃 26F',
    brandName: 'ULLALA',
    categoryKey: 'pajamas',
    shopeeCategory: '',
    status: 'ACTIVE',
    summary: '柔軟的奶油黃套裝，適合秋冬穿著的居家睡衣。',
    descriptionHtml: '<p>材質｜100% Cotton</p>',
    images: [{ url: '/uploads/shopee/123/a.webp', width: 600, height: 800 }],
    variants: [{ sourceId: '1', name: '單一規格', options: {}, price: 2300, stock: 2, preorder: false }],
    ...over,
  }) as ShopeeProduct

describe('一件商品 → 模板的列', () => {
  it('單一規格：一列，不填規格欄，現貨 1 天', () => {
    const plan = planListing(product(), 'https://x.tw')
    expect(plan.rows).toHaveLength(1)
    expect(plan.rows[0]).toMatchObject({
      B: '授權販售',
      C: 'ULLALA',
      D: 'https://x.tw/uploads/pinkoi/123/a.jpg',
      E: 'ULLALA韓國睡衣 Puti 套裝 奶油黃 26F',
      I: 1,
      J: null,
      L: null,
      Q: 2,
      R: 2300,
      U: '棉．麻',
      X: '給她',
    })
  })

  it('圖片檔名用官網檔名的識別碼，排除清單裡的圖不放', () => {
    const plan = planListing(
      product({
        images: [
          { url: '/uploads/shopee/123/ullala-套裝-主圖-vquk8y3e.webp', width: 600, height: 800 },
          { url: '/uploads/shopee/123/ullala-套裝-商品圖-1-ab12cd34.webp', width: 600, height: 800 },
        ],
      }),
      'https://x.tw',
      new Set(['/uploads/shopee/123/ullala-套裝-主圖-vquk8y3e.webp']),
    )
    expect(plan.images.map((i) => i.file)).toEqual(['123/ab12cd34.jpg'])
  })

  it('有 pinkoi:gallery 的圖就直接用（蝦皮原圖，第一張是外框主圖）', () => {
    const plan = planListing(product(), 'https://x.tw', new Set(), ['123/01.jpg', '123/02.jpg'])
    expect(plan.images.map((i) => i.url)).toEqual([
      'https://x.tw/uploads/pinkoi/gallery/123/01.jpg',
      'https://x.tw/uploads/pinkoi/gallery/123/02.jpg',
    ])
    expect(plan.images.every((i) => i.source === '')).toBe(true)
    expect(plan.notes.some((n) => n.includes('pinkoi:gallery'))).toBe(false)
  })

  it('全部預購：接單訂製 28 天，數量填預設值', () => {
    const plan = planListing(
      product({
        variants: [
          { sourceId: '1', name: 'M', options: {}, price: 2300, stock: 0, preorder: true },
          { sourceId: '2', name: 'L', options: {}, price: 2300, stock: 0, preorder: true },
        ],
      }),
      'https://x.tw',
    )
    expect(plan.rows).toHaveLength(2)
    expect(plan.rows[0]).toMatchObject({ I: null, J: 28, L: '自訂', M: 'M', Q: 10 })
    expect(plan.rows[1]).toEqual({ L: '自訂', M: 'L', P: null, Q: 10, R: 2300 })
  })

  it('現貨與預購混合：現貨 1 天，預購規格名稱加註，描述開頭說明', () => {
    const plan = planListing(
      product({
        variants: [
          { sourceId: '1', name: '白色M', options: {}, price: 3200, stock: 1, preorder: false },
          { sourceId: '2', name: '白色L', options: {}, price: 3200, stock: 0, preorder: true },
        ],
      }),
      'https://x.tw',
    )
    expect(plan.rows[0]).toMatchObject({ I: 1, J: null, M: '白色M', Q: 1 })
    expect(plan.rows[1]).toMatchObject({ M: '白色L（預購）', Q: 10 })
    expect(String(plan.rows[0].AA)).toMatch(/^※ 標示（預購）/)
  })

  it('男款給他', () => {
    expect(planListing(product({ name: 'LUNALUZ 經典海軍領睡衣套裝｜男款藍白條紋' }), '').rows[0].X).toBe('給他')
  })
})

describe('模板 XML', () => {
  it('列依欄位排序、字串跳脫、空值不輸出', () => {
    expect(rowsXml([{ AA: 'a<b', A: 1, C: null }], 10)).toBe(
      '<row r="10"><c r="A10"><v>1</v></c><c r="AA10" t="inlineStr"><is><t xml:space="preserve">a&lt;b</t></is></c></row>',
    )
  })

  it('讀出已核准品牌（hidden 工作表 A 欄）', () => {
    const xml =
      '<row r="1"><c r="A1" t="inlineStr"><is><t>ULLALA</t></is></c><c r="B1" t="inlineStr"><is><t>x</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>JO&#39;S LOUNGE</t></is></c></row>'
    expect(approvedBrands(xml)).toEqual(['ULLALA', "JO'S LOUNGE"])
  })
})

describe('Pinkoi 商品圖順序', () => {
  const img = (id: string, role = id) => ({ url: `https://cf.shopeesz.com/file/${id}`, role })

  it('照片依序放，有尺寸表時最後一格留給它', () => {
    const photos = Array.from({ length: 12 }, (_, i) => img(`p${i + 1}`))
    const picked = pickGallery(photos, [img('chart')])
    expect(picked).toHaveLength(9)
    expect(picked.map((p) => p.role)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'chart'])
  })

  it('沒有尺寸表就 9 張都是照片；照片少時尺寸表全放', () => {
    expect(pickGallery(Array.from({ length: 12 }, (_, i) => img(`p${i}`)), [])).toHaveLength(9)
    expect(pickGallery([img('a')], [img('c1'), img('c2')]).map((p) => p.role)).toEqual(['a', 'c1', 'c2'])
  })

  it('同一張圖（蝦皮圖片 ID 相同）只放一次', () => {
    expect(pickGallery([img('a', '主圖'), img('a', '粉色'), img('b')], []).map((p) => p.role)).toEqual(['主圖', 'b'])
  })
})
