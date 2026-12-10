import { describe, expect, it } from 'vitest'
import { matchApiKey, parseApiKeys, presentedKey } from './keys'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

describe('parseApiKeys', () => {
  it('空字串 = 沒有金鑰（API 關閉）', () => {
    expect(parseApiKeys('')).toEqual([])
    expect(parseApiKeys(' , ')).toEqual([])
  })

  it('解析多把，名稱與順序保留', () => {
    expect(parseApiKeys(`claude:${A}, gpt:${B}`).map((k) => k.name)).toEqual(['claude', 'gpt'])
  })

  it('金鑰本身可以含冒號（只切第一個）', () => {
    expect(matchApiKey(parseApiKeys(`x:${A}:tail`), `${A}:tail`)).toBe('x')
  })

  it.each([
    ['沒有名稱', `:${A}`],
    ['沒有冒號', A],
    ['金鑰太短', 'claude:short'],
    ['名稱有空白', `my ai:${A}`],
    ['名稱重複', `x:${A},x:${B}`],
  ])('格式錯誤直接丟錯：%s', (_label, raw) => {
    expect(() => parseApiKeys(raw)).toThrow()
  })
})

describe('matchApiKey', () => {
  const keys = parseApiKeys(`claude:${A},gpt:${B}`)

  it('對到哪把回傳那把的名稱', () => {
    expect(matchApiKey(keys, A)).toBe('claude')
    expect(matchApiKey(keys, B)).toBe('gpt')
  })

  it('錯的、空的、沒設金鑰時都回 null', () => {
    expect(matchApiKey(keys, `${A}x`)).toBeNull()
    expect(matchApiKey(keys, '')).toBeNull()
    expect(matchApiKey(keys, null)).toBeNull()
    expect(matchApiKey([], A)).toBeNull()
  })
})

describe('presentedKey', () => {
  it('只接受 Authorization: Bearer', () => {
    expect(presentedKey(new Headers({ authorization: `Bearer ${A}` }))).toBe(A)
    expect(presentedKey(new Headers({ authorization: `bearer  ${A} ` }))).toBe(A)
  })

  it('X-API-Key 不接受（Caddy log 不會遮它，金鑰會明文落地）', () => {
    expect(presentedKey(new Headers({ 'x-api-key': A }))).toBeNull()
  })

  it('其他格式不接受', () => {
    expect(presentedKey(new Headers({ authorization: `Basic ${A}` }))).toBeNull()
    expect(presentedKey(new Headers({ authorization: `Bearer ${A} extra` }))).toBeNull()
    expect(presentedKey(new Headers())).toBeNull()
  })
})
