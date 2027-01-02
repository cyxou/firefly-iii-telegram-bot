import { describe, expect, it } from 'vitest'
import { createConfig } from '#root/config.js'
import { ENV_SETTING_ENTRIES, locales } from '#root/lib/settings-store.js'

const BOT_TOKEN = '123456:ABCdef'
const configKey = (field: string, row: { configKey?: string }) => (row.configKey ?? field) as string

describe('createConfig', () => {
  it('parses a valid env map', () => {
    const c = createConfig({
      BOT_TOKEN,
      ALLOWED_TG_USER_IDS: '1, 22 ,333',
      DISABLE_UNAUTHORIZED_USER_LOG: 'true',
      REDIS_URL: 'redis://localhost:6380',
      FIREFLY_URL: 'https://ff.example.com',
      DEFAULT_ASSET_ACCOUNT_ID: '42',
    })
    expect(c.botToken).toBe(BOT_TOKEN)
    expect(c.allowedUserIds).toEqual([1, 22, 333])
    expect(c.disableUnauthorizedUserLog).toBe(true)
    expect(c.redisUrl).toBe('redis://localhost:6380')
    expect(c.fireflyUrl).toBe('https://ff.example.com')
    expect(c.fireflyApiUrl).toBe('https://ff.example.com/api') // derived default
    expect(c.defaultAssetAccountId).toBe('42')
  })

  it('defaults: empty allowlist, no redis url override, env firefly blank', () => {
    const c = createConfig({ BOT_TOKEN })
    expect(c.allowedUserIds).toEqual([])
    expect(c.disableUnauthorizedUserLog).toBe(false)
    expect(c.redisUrl).toBe('redis://localhost:6379')
    expect(c.fireflyUrl).toBe('')
    expect(c.fireflyApiUrl).toBe('')
    expect(c.defaultAssetAccountId).toBe('')
    expect(c.defaultLanguage).toBe('') // '' = unset; the seed resolves it to en
  })

  it('rejects a malformed bot token', () => {
    expect(() => createConfig({ BOT_TOKEN: 'nope' })).toThrow()
  })

  it('FIREFLY_API_URL set explicitly wins over the derived default', () => {
    const c = createConfig({
      BOT_TOKEN,
      FIREFLY_URL: 'https://ff',
      FIREFLY_API_URL: 'http://firefly:8080/api',
    })
    expect(c.fireflyApiUrl).toBe('http://firefly:8080/api')
  })

  // issue #88: env-seeded settings are declared once, in ENV_SETTINGS —
  // these iterate the table, so a new row is covered without a new test
  describe('env-seeded settings come from the table', () => {
    it('every row lands its env var in its config field', () => {
      const input: Record<string, string> = { BOT_TOKEN }
      const expected: Record<string, string> = {}
      for (const [field, row] of ENV_SETTING_ENTRIES) {
        // values no default produces, so the row is what carried them
        input[row.env] = field === 'language' ? 'ru' : `x-${field}`
        expected[configKey(field, row)] = input[row.env]!
      }
      const config = createConfig(input) as Record<string, unknown>
      expect(config).toMatchObject(expected)
    })

    it.each(['', '   '])('a blank env var (%j) counts as unset', (blank) => {
      const unset = createConfig({ BOT_TOKEN }) as Record<string, unknown>
      for (const [field, row] of ENV_SETTING_ENTRIES) {
        const empty = createConfig({ BOT_TOKEN, [row.env]: blank }) as Record<string, unknown>
        expect(empty[configKey(field, row)], row.env).toEqual(unset[configKey(field, row)])
      }
    })
  })

  describe('DEFAULT_LANGUAGE', () => {
    it('accepts every shipped locale', () => {
      for (const locale of locales) {
        expect(createConfig({ BOT_TOKEN, DEFAULT_LANGUAGE: locale }).defaultLanguage).toBe(locale)
      }
    })

    it('is case- and whitespace-insensitive', () => {
      for (const spelling of ['RU', 'It', ' es ']) {
        expect(createConfig({ BOT_TOKEN, DEFAULT_LANGUAGE: spelling }).defaultLanguage).toBe(
          spelling.trim().toLowerCase(),
        )
      }
    })

    it('an invalid value warns and falls back to en instead of throwing', () => {
      const warnings: string[] = []
      const c = createConfig({ BOT_TOKEN, DEFAULT_LANGUAGE: 'kl' }, (m) => warnings.push(m))
      expect(c.defaultLanguage).toBe('en')
      expect(warnings).toEqual(['Invalid DEFAULT_LANGUAGE="kl" — using "en"'])
    })
  })
})
