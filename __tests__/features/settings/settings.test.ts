import { describe, expect, it } from 'vitest'
import dayjs from 'dayjs'
import pkg from '../../../package.json'
import { i18n } from '#root/bot/i18n.js'
import { createConfig } from '#root/config.js'
import { defaultSettings } from '#root/lib/settings-store.js'
import {
  createTestBot,
  createTestFireflyService,
  findButton,
  generateCallbackQueryUpdate,
  generateMessageUpdate,
  initializeBot,
  setupMockApi,
  testAccount,
} from '../../helpers/bot.js'

const URL_BUTTON = '🔗 Firefly URL'
const TOKEN_BUTTON = '🔑 Access Token'
const CHECK_BUTTON = '🔌 Check connection'

async function setup(opts: Parameters<typeof createTestBot>[0] = {}) {
  const { bot, settingsStore } = createTestBot(opts)
  const api = setupMockApi(bot)
  await initializeBot(bot)
  const send = (text: string) => bot.handleUpdate(generateMessageUpdate(text, { isCommand: true }))
  const click = async (label: string) => {
    const btn = findButton(api.getOutgoingRequests(), label)
    if (!btn) throw new Error(`button not found: ${label}`)
    await bot.handleUpdate(generateCallbackQueryUpdate(btn.data, { messageId: btn.messageId }))
  }
  return { bot, settingsStore, api, send, click }
}

describe('settings feature', () => {
  it('shows NOT SPECIFIED markers for a fresh user', async () => {
    const { api, send } = await setup()
    await send('/settings')
    const text = (api.getOutgoingRequests().find((r) => r.method === 'sendMessage')?.payload as any)
      .text
    expect(text).toContain(i18n.t('en', 'settings.notSpecified'))
  })

  // issue #72: the settings screen shows the running bot version, read from package.json
  it('shows the bot version from package.json', async () => {
    const { api, send } = await setup()
    await send('/settings')
    const text = (api.getOutgoingRequests().find((r) => r.method === 'sendMessage')?.payload as any)
      .text
    expect(text).toContain(`Bot Version*: ${pkg.version}`)
  })

  it('firefly url flow: rejects bad url, accepts good one, persists to the store', async () => {
    const { api, send, click, settingsStore } = await setup()
    await send('/settings')
    await click(URL_BUTTON)
    await send('not a url')
    let replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect((replies.at(-1)!.payload as any).text).toContain(i18n.t('en', 'settings.badUrl'))

    await send('https://ff.example.com')
    const saved = await settingsStore.get(1111111)
    expect(saved?.fireflyUrl).toBe('https://ff.example.com')
    expect(saved?.fireflyApiUrl).toBe('https://ff.example.com/api')
    replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect((replies.at(-1)!.payload as any).text).toContain('ff.example.com')
  })

  it('token flow rejects a short token and stores a long one', async () => {
    const { api, send, click, settingsStore } = await setup()
    await send('/settings')
    await click(TOKEN_BUTTON)
    await send('short')
    let replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect((replies.at(-1)!.payload as any).text).toContain(i18n.t('en', 'settings.badAccessToken'))

    const longToken = 't'.repeat(500)
    await send(longToken)
    expect((await settingsStore.get(1111111))?.fireflyAccessToken).toBe(longToken)
    replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect((replies.at(-1)!.payload as any).text).toContain('t...')
  })

  // Regression: token tail "r_cs" made Telegram reject the whole settings screen
  // with "can't parse entities" — legacy Markdown read _ as an italic opener.
  it('escapes Markdown metachars in stored values (token tail, URL)', async () => {
    const { api, send } = await setup({
      settings: defaultSettings({
        fireflyUrl: 'http://my_host:8888',
        fireflyApiUrl: 'http://my_host:8888/api',
        fireflyAccessToken: `ey${'A'.repeat(600)}r_cs`,
      }),
    })
    await send('/settings')
    const text = (api.getOutgoingRequests().find((r) => r.method === 'sendMessage')?.payload as any)
      .text
    expect(text).toContain('r\\_cs')
    expect(text).toContain('my\\_host')
  })

  it('check connection reports the firefly user email', async () => {
    const { api, send, click } = await setup({
      settings: defaultSettings({
        fireflyUrl: 'https://ff',
        fireflyApiUrl: 'https://ff/api',
        fireflyAccessToken: 'x'.repeat(500),
      }),
    })
    await send('/settings')
    await click(CHECK_BUTTON)
    const replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect((replies.at(-1)!.payload as any).text).toContain(
      i18n.t('en', 'settings.connectionSuccess', { email: 'test@example.com' }),
    )
  })

  it('default asset account selection persists to the store', async () => {
    const { send, click, settingsStore } = await setup({
      settings: defaultSettings({
        fireflyUrl: 'https://ff',
        fireflyApiUrl: 'https://ff/api',
        fireflyAccessToken: 'x'.repeat(500),
      }),
      firefly: createTestFireflyService({
        accounts: [testAccount('1', 'Checking'), testAccount('2', 'Savings')],
      }),
    })
    await send('/settings')
    await click('💳 Default asset account')
    await click('Checking')
    expect((await settingsStore.get(1111111))?.defaultSourceAccount?.name).toBe('Checking')
  })

  // Regression: back handlers passed reply_markup explicitly, so @grammyjs/menu's
  // markup injection never consumed the nav and the library fired a redundant
  // editMessageReplyMarkup — Telegram 400 "message is not modified" on live.
  it('navigating back from the account menu renders settings without a redundant markup edit', async () => {
    const { api, send, click } = await setup({
      settings: defaultSettings({
        fireflyUrl: 'https://ff',
        fireflyApiUrl: 'https://ff/api',
        fireflyAccessToken: 'x'.repeat(500),
      }),
      firefly: createTestFireflyService({
        accounts: [testAccount('1', 'Checking'), testAccount('2', 'Savings')],
      }),
    })
    await send('/settings')
    await click('💳 Default asset account')
    await click('Checking')
    await click('🔙')
    const edits = api.getOutgoingRequests().filter((r) => r.method === 'editMessageText')
    expect((edits.at(-1)!.payload as any).text).toContain('*Settings*')
    expect((edits.at(-1)!.payload as any).reply_markup?.inline_keyboard).toBeDefined()
    expect(api.getOutgoingRequests().some((r) => r.method === 'editMessageReplyMarkup')).toBe(false)
  })

  it('language switch persists to the store', async () => {
    const { send, click, settingsStore } = await setup()
    await send('/settings')
    await click('🌐 Language')
    await click('🇪🇸 Spanish')
    expect((await settingsStore.get(1111111))?.language).toBe('es')
  })

  // v3 deployment story: env credentials must stay a live layer, never get
  // baked into the per-user store by a non-credential save.
  describe('env-seeded credentials', () => {
    const envConfig = {
      fireflyUrl: 'https://env-firefly.example.com',
      fireflyApiUrl: 'https://env-firefly.example.com/api',
      fireflyAccessToken: 'e'.repeat(500),
    }

    it('a language switch does not persist env credentials to the store', async () => {
      const { api, send, click, settingsStore } = await setup({ config: envConfig })
      await send('/settings')
      await click('🌐 Language')
      await click('🇪🇸 Spanish')
      const saved = await settingsStore.get(1111111)
      expect(saved?.language).toBe('es')
      expect(saved?.fireflyUrl).toBeUndefined()
      expect(saved?.fireflyApiUrl).toBeUndefined()
      expect(saved?.fireflyAccessToken).toBeUndefined()

      // env credentials still backfill the user after the partial save, so
      // rotating the env token keeps reaching them
      await send('/settings')
      const text = (
        api
          .getOutgoingRequests()
          .filter((r) => r.method === 'sendMessage')
          .at(-1)!.payload as any
      ).text
      expect(text).toContain('env-firefly.example.com')
    })

    it('user-saved credentials win over env credentials', async () => {
      const { api, send } = await setup({
        settings: defaultSettings({
          fireflyUrl: 'https://my-firefly.example.com',
          fireflyApiUrl: 'https://my-firefly.example.com/api',
          fireflyAccessToken: 'm'.repeat(500),
        }),
        config: envConfig,
      })
      await send('/settings')
      const text = (
        api.getOutgoingRequests().find((r) => r.method === 'sendMessage')?.payload as any
      ).text
      expect(text).toContain('my-firefly.example.com')
      expect(text).not.toContain('env-firefly.example.com')
    })
  })

  // issue #61: DEFAULT_ASSET_ACCOUNT_ID pre-configures the default asset
  // account with the same live-layer semantics as env credentials.
  describe('env-seeded default asset account', () => {
    const envConfig = {
      fireflyUrl: 'https://env-firefly.example.com',
      fireflyApiUrl: 'https://env-firefly.example.com/api',
      fireflyAccessToken: 'e'.repeat(500),
      defaultAssetAccountId: '42',
    }
    const accounts = [testAccount('1', 'Checking'), testAccount('42', 'Savings')]

    it('settings shows the env account id instead of NOT SPECIFIED, and the picker marks it', async () => {
      const { api, send, click } = await setup({
        config: envConfig,
        firefly: createTestFireflyService({ accounts }),
      })
      await send('/settings')
      const text = (
        api.getOutgoingRequests().find((r) => r.method === 'sendMessage')?.payload as any
      ).text
      expect(text).toContain('ID 42')
      expect(text).not.toContain(i18n.t('en', 'settings.notSpecified'))

      // seeding reaches the picker: the env account carries the ✅ marker
      await click('💳 Default asset account')
      expect(findButton(api.getOutgoingRequests(), 'Savings ✅')).toBeDefined()
    })

    it('a language switch does not persist the env default account (env stays live)', async () => {
      const { api, send, click, settingsStore } = await setup({
        config: envConfig,
        firefly: createTestFireflyService({ accounts }),
      })
      await send('/settings')
      await click('🌐 Language')
      await click('🇪🇸 Spanish')
      expect((await settingsStore.get(1111111))?.defaultSourceAccount).toBeUndefined()

      // env still backfills after the partial save — rotating the id keeps reaching the user
      await send('/settings')
      const text = (
        api
          .getOutgoingRequests()
          .filter((r) => r.method === 'sendMessage')
          .at(-1)!.payload as any
      ).text
      expect(text).toContain('ID 42')
    })

    it('a user-picked account overrides env and persists', async () => {
      const { send, click, settingsStore } = await setup({
        config: envConfig,
        firefly: createTestFireflyService({ accounts }),
      })
      await send('/settings')
      await click('💳 Default asset account')
      await click('Checking')
      expect((await settingsStore.get(1111111))?.defaultSourceAccount?.name).toBe('Checking')
    })
  })

  // issue #88: DEFAULT_LANGUAGE seeds the language with the same live-layer
  // semantics as the other env settings — added through the table only.
  describe('env-seeded default language', () => {
    const ruConfig = { defaultLanguage: 'ru' }
    const envCreds = {
      fireflyUrl: 'https://env-firefly.example.com',
      fireflyApiUrl: 'https://env-firefly.example.com/api',
      fireflyAccessToken: 'e'.repeat(500),
    }
    const lastText = (api: ReturnType<typeof setupMockApi>) =>
      (
        api
          .getOutgoingRequests()
          .filter((r) => r.method === 'sendMessage')
          .at(-1)!.payload as any
      ).text

    it('a user with no saved settings gets every screen in the env language, before configuration', async () => {
      const { api, send, click } = await setup({ config: ruConfig })
      await send('/start')
      expect(lastText(api)).toContain(i18n.t('ru', 'needToSet'))
      await send('/settings')
      expect(lastText(api)).toContain(i18n.t('ru', 'settings.notSpecified'))
      expect(lastText(api)).not.toContain(i18n.t('en', 'settings.notSpecified'))
      // dayjs follows the same locale as the replies
      expect(dayjs.locale()).toBe('ru')

      // the language menu marks the env language as active
      await click('🌐Язык')
      expect(findButton(api.getOutgoingRequests(), '🇷🇺 Русский ✅')).toBeDefined()
    })

    it('DEFAULT_LANGUAGE alone must not make an unconfigured user look configured', async () => {
      const { send, api } = await setup({ config: ruConfig })
      await send('/accounts')
      expect(lastText(api)).toContain(i18n.t('ru', 'mdlwr.noFireflyURLFound'))
    })

    it('picking another language persists it and survives a restart', async () => {
      const { send, click, settingsStore } = await setup({ config: ruConfig })
      await send('/settings')
      await click('🌐Язык')
      await click('🇪🇸 Испанский')
      expect((await settingsStore.get(1111111))?.language).toBe('es')

      // "restart": a fresh bot over the same store keeps the user's choice
      const restarted = createTestBot({ config: ruConfig, settingsStore })
      const api2 = setupMockApi(restarted.bot)
      await initializeBot(restarted.bot)
      await restarted.bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))
      expect(lastText(api2)).toContain(i18n.t('es', 'needToSet'))
    })

    it('picking the env language stores nothing for it; rotating the env reaches the user', async () => {
      // with env credentials the seed is live, so equal fields are dropped
      const config = { ...envCreds, defaultLanguage: 'ru' }
      const { send, click, settingsStore } = await setup({ config })
      await send('/settings')
      await click('🌐Язык')
      await click('🇷🇺 Русский ✅') // the env language, marked active
      // nothing env-seeded baked in (only the never-seeded destination ref remains)
      const saved = await settingsStore.get(1111111)
      expect(saved?.language).toBeUndefined()
      expect(saved?.fireflyAccessToken).toBeUndefined()

      const rotated = createTestBot({
        config: { ...envCreds, defaultLanguage: 'it' },
        settingsStore,
      })
      const api2 = setupMockApi(rotated.bot)
      await initializeBot(rotated.bot)
      await rotated.bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))
      expect(lastText(api2)).toContain(i18n.t('it', 'welcome'))
    })

    // no env Firefly credentials: users configure in chat. The seed must still
    // be the layer under their saves — the credential gate only decides whether
    // ctx.settings exists.
    describe('without env credentials', () => {
      const restart = async (
        settingsStore: ReturnType<typeof createTestBot>['settingsStore'],
        config = ruConfig,
      ) => {
        const restarted = createTestBot({ config, settingsStore })
        const api = setupMockApi(restarted.bot)
        await initializeBot(restarted.bot)
        return { ...restarted, api }
      }

      it('saving credentials in chat keeps the env language and stores no language', async () => {
        const { api, send, click, settingsStore } = await setup({ config: ruConfig })
        await send('/settings')
        await click(URL_BUTTON)
        await send('https://ff.example.com')
        await click(TOKEN_BUTTON)
        await send('t'.repeat(500))
        const saved = await settingsStore.get(1111111)
        expect(saved?.fireflyUrl).toBe('https://ff.example.com')
        expect(saved?.language).toBeUndefined() // env-seeded, not baked in
        expect(lastText(api)).toContain(i18n.t('ru', 'settings.notSpecified'))
        expect(dayjs.locale()).toBe('ru')
      })

      it('a stored user who never chose a language follows a later rotation', async () => {
        const { send, click, settingsStore } = await setup({ config: ruConfig })
        await send('/settings')
        await click(URL_BUTTON)
        await send('https://ff.example.com')

        const rotated = await restart(settingsStore, { defaultLanguage: 'it' })
        await rotated.bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))
        expect(lastText(rotated.api)).toContain(i18n.t('it', 'welcome'))
      })

      it('picking English with no DEFAULT_LANGUAGE set is a choice that outlives a later one', async () => {
        // the seed is the hard-coded 'en' here, so this pick equals it — but there
        // is no env value to follow, so it must not be dropped as "just the seed"
        const { send, click, settingsStore } = await setup()
        await send('/settings')
        await click('🌐 Language')
        await click('🇬🇧 English ✅')
        expect((await settingsStore.get(1111111))?.language).toBe('en')
        const rotated = await restart(settingsStore, { defaultLanguage: 'ru' })
        await rotated.bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))
        expect(lastText(rotated.api)).toContain(i18n.t('en', 'welcome'))
      })

      it('a user who picks another language keeps it across restarts', async () => {
        const { send, click, settingsStore } = await setup({ config: ruConfig })
        await send('/settings')
        await click('🌐Язык')
        await click('🇪🇸 Испанский')
        expect((await settingsStore.get(1111111))?.language).toBe('es')

        const restarted = await restart(settingsStore)
        await restarted.bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))
        expect(lastText(restarted.api)).toContain(i18n.t('es', 'needToSet'))
      })
    })

    it('an invalid DEFAULT_LANGUAGE starts the bot in English', async () => {
      const { api, send } = await setup({
        config: createConfig({
          BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrsTUVwxyz',
          DEFAULT_LANGUAGE: 'kl',
        }),
      })
      await send('/start')
      expect(lastText(api)).toContain(i18n.t('en', 'needToSet'))
    })
  })
})
