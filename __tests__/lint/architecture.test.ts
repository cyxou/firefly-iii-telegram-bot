import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENV_SETTING_ENTRIES } from '#root/lib/settings-store.js'

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : []
  })
}

const src = walk('src')

describe('architecture rules', () => {
  it('menus only via @grammyjs/menu — no raw InlineKeyboard/callbackQuery/vm', () => {
    for (const file of src) {
      const content = readFileSync(file, 'utf8')
      expect(content, file).not.toMatch(/new InlineKeyboard\b/)
      expect(content, file).not.toMatch(/\.callbackQuery\(/)
      expect(content, file).not.toMatch(/from 'node:vm'/)
    }
  })

  it('generated firefly client is only imported inside lib/firefly', () => {
    for (const file of src) {
      if (file.includes(path.join('lib', 'firefly'))) continue
      const content = readFileSync(file, 'utf8')
      expect(content, file).not.toMatch(/#root\/lib\/firefly\/(api|generated)/)
      expect(content, file).not.toMatch(/from '\..*\/(api|generated)\//)
    }
  })

  it('sessionData never grows a shared step field', () => {
    const content = readFileSync('src/bot/context.ts', 'utf8')
    // The rule targets a SHARED step directly on SessionData. Per-flow step
    // discriminators (settingsFlow/categoryFlow/txnFlow — inline or in a named
    // flow interface) are the sanctioned Router-keying pattern.
    const sessionData = content.match(/export interface SessionData \{[\s\S]*?\n\}/)![0]
    expect(sessionData).not.toMatch(/^\s{2}step\??:/m)
  })

  it('issue-form Affected Area options cover every bot feature', () => {
    // 'unhandled' is middleware, not a user-facing feature area.
    const features = readdirSync('src/bot/features').filter((f) => f !== 'unhandled')
    for (const form of ['bug_report.yml', 'feature_request.yml']) {
      const content = readFileSync(
        path.join('.github', 'ISSUE_TEMPLATE', form),
        'utf8',
      ).toLowerCase()
      for (const feature of features)
        expect(content, `${form}: missing area option for "${feature}"`).toContain(feature)
    }
  })

  it('no cleanupSessionData and no @grammyjs/conversations', () => {
    for (const file of src) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('cleanupSessionData')
      expect(readFileSync(file, 'utf8'), file).not.toContain('@grammyjs/conversations')
    }
    expect(readFileSync('package.json', 'utf8')).not.toContain('@grammyjs/conversations')
  })

  it('boot error names the Redis target via redisTarget, never a raw REDIS_URL', () => {
    // REDIS_URL may carry a password and the message goes to the log.
    const main = readFileSync('src/main.ts', 'utf8')
    expect(main).not.toMatch(/\$\{REDIS_URL\b/)
    expect(main).toContain('${redisTarget(REDIS_URL)}')
  })

  it('i18n never imports the config singleton (cycle + throw-at-import reach)', () => {
    const i18n = readFileSync('src/bot/i18n.ts', 'utf8')
    expect(i18n).not.toMatch(/#root\/config\.js/)
  })

  it('every env-seeded setting is declared in the table and documented (issue #88: one row + docs)', () => {
    // lib ← config ← bot: the table is the only place env wiring lives
    for (const file of src) {
      if (file.endsWith(path.join('lib', 'settings-store.ts'))) continue
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/process\.env\.(FIREFLY_|DEFAULT_)/)
    }
    const example = readFileSync('.example.env', 'utf8')
    const readme = readFileSync('README.md', 'utf8')
    for (const [, row] of ENV_SETTING_ENTRIES) {
      expect(example, row.env).toMatch(new RegExp(`^#?${row.env}=`, 'm'))
      expect(readme, row.env).toContain(row.env)
    }
  })
})
