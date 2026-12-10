import { describe, expect, it, vi } from 'vitest'

/**
 * 假 DNS：rebind.test 解析到內網。用來驗證檢查發生在「連線當下」的 lookup，
 * 而不是只在 fetch 前查一次 —— 後者擋不住 DNS rebinding。
 */
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>()
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    if (hostname === 'rebind.test') return callback(null, [{ address: '10.0.0.5', family: 4 }])
    if (hostname === 'mixed.test') {
      return callback(null, [
        { address: '93.184.215.14', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ])
    }
    return (actual.lookup as (...args: unknown[]) => void)(hostname, options, callback)
  }) as typeof actual.lookup
  return { ...actual, default: { ...actual, lookup }, lookup }
})

const { downloadImage, isBlockedAddress } = await import('./images')

describe('isBlockedAddress：伺服器不替人抓內網', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.5',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    '::127.0.0.1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::',
    'not-an-ip',
  ])('%s → 擋', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true)
  })

  it.each(['8.8.8.8', '103.1.221.67', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('%s → 放行', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false)
  })
})

describe('downloadImage', () => {
  it.each([
    'http://127.0.0.1/a.jpg',
    'http://localhost/a.jpg',
    'http://db.localhost/a.jpg',
    'http://[::1]/a.jpg',
    'http://169.254.169.254/latest/meta-data',
    'http://2130706433/a.jpg', // 127.0.0.1 的十進位寫法，URL 會正規化成 127.0.0.1
  ])('%s 在連線前就被擋', async (url) => {
    await expect(downloadImage(url)).rejects.toThrow('內網')
  })

  it('主機名解析到內網（DNS rebinding）→ 連線當下擋', async () => {
    await expect(downloadImage('http://rebind.test/a.jpg')).rejects.toThrow('內網')
  })

  it('解析結果只要有一個是內網就整個擋', async () => {
    await expect(downloadImage('https://mixed.test/a.jpg')).rejects.toThrow('內網')
  })

  it('非 80／443 埠不接受（不讓人拿來掃外部服務）', async () => {
    await expect(downloadImage('http://example.com:6379/')).rejects.toThrow('80')
  })

  it('非 http(s) 不接受', async () => {
    await expect(downloadImage('file:///etc/passwd')).rejects.toThrow('http')
  })
})
