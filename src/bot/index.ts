import type { BotConfig, StorageAdapter } from 'grammy'
import type { Context, SessionData } from '#root/bot/context.js'
import type { Config } from '#root/config.js'
import type { FireflyServiceFactory } from '#root/lib/firefly/service.js'
import type { EnvConfig, SettingsStore, UserSettings } from '#root/lib/settings-store.js'
import type { Logger } from '#root/logger.js'
import { sequentialize } from '@grammyjs/runner'
import { session, Bot as TelegramBot } from 'grammy'
import { accountsFeature } from '#root/bot/features/accounts/index.js'
import { categoriesFeature } from '#root/bot/features/categories/index.js'
import { reportsFeature } from '#root/bot/features/reports/index.js'
import { settingsFeature } from '#root/bot/features/settings/index.js'
import { startFeature } from '#root/bot/features/start/index.js'
import { transactionsFeature } from '#root/bot/features/transactions/index.js'
import { unhandledFeature } from '#root/bot/features/unhandled/index.js'
import { errorHandler } from '#root/bot/handlers/error.js'
import { i18n } from '#root/bot/i18n.js'
import { accessControl } from '#root/bot/middlewares/access-control.js'
import { setLocaleFromSettings } from '#root/bot/middlewares/locale.js'
import { requireSettings } from '#root/bot/middlewares/require-settings.js'
import { updateLogger } from '#root/bot/middlewares/update-logger.js'
import { defaultSettings, ENV_SETTING_ENTRIES } from '#root/lib/settings-store.js'

export interface Dependencies {
  config: Config
  logger: Logger
  settingsStore: SettingsStore
  firefly: FireflyServiceFactory
  sessionStorage: StorageAdapter<SessionData>
}

function getSessionKey(ctx: Omit<Context, 'session'>) {
  return ctx.chat?.id.toString()
}

// The env seed: every ENV_SETTINGS row, always — credentials are '' when the
// deployment set none. It is the layer under whatever the user stored and the
// reference for the drop-on-save rule; whether ctx.settings exists at all is a
// separate question (the credential gate in createBot).
function envDefaults(config: Config): UserSettings {
  const seeded = defaultSettings()
  for (const [field, row] of ENV_SETTING_ENTRIES) {
    const value = config[(row.configKey ?? field) as keyof EnvConfig]
    Object.assign(seeded, { [field]: row.to ? row.to(value) : value })
  }
  return seeded
}

// A save persists an env-seeded field only when the user chose their own
// value; otherwise it's dropped so env stays the live source — a language
// switch must not bake env secrets into settings.json, and rotating an env
// var must keep reaching users who never chose their own.
function toStored(
  config: Config,
  env: UserSettings,
  stored: Partial<UserSettings> | undefined,
  incoming: UserSettings,
): Partial<UserSettings> {
  const out: Partial<UserSettings> = { ...incoming }
  for (const [field, row] of ENV_SETTING_ENTRIES) {
    // no DEFAULT_LANGUAGE: the seed is the hard-coded default, nothing to follow
    if (field === 'language' && config.defaultLanguage === '') continue
    const equals: (a: unknown, b: unknown) => boolean = row.equals ?? Object.is
    if (stored?.[field] === undefined && equals(incoming[field], env[field])) delete out[field]
  }
  return out
}

export function createBot(token: string, deps: Dependencies, botConfig?: BotConfig<Context>) {
  const bot = new TelegramBot<Context>(token, botConfig)

  // DI seam: everything a handler touches arrives here — tests swap these, never module-mock.
  bot.use(async (ctx, next) => {
    ctx.config = deps.config
    ctx.logger = deps.logger.child({ update_id: ctx.update.update_id })
    const stored = ctx.from ? await deps.settingsStore.get(ctx.from.id) : undefined
    // Stored settings (what the user set themselves) override the env seed
    // field by field; env backfills the rest and rotates freely underneath.
    // Gate (unchanged): a user with nothing stored and no env credentials has
    // no ctx.settings, so the /settings gate keeps catching them. The seed
    // itself is still on ctx so flows that build a save start from it.
    const env = envDefaults(deps.config)
    const configured = env.fireflyUrl !== '' || env.fireflyAccessToken !== ''
    ctx.envSettings = env
    ctx.settings = stored || configured ? { ...defaultSettings(), ...env, ...stored } : undefined
    ctx.firefly = deps.firefly(ctx.settings ?? env)
    ctx.saveSettings = async (settings) => {
      await deps.settingsStore.save(ctx.from!.id, toStored(deps.config, env, stored, settings))
      ctx.settings = settings
    }
    await next()
  })

  const protectedBot = bot.errorBoundary(errorHandler)

  // Load-bearing order (spec §1): updateLogger → accessControl → sequentialize →
  // session → i18n → locale-from-settings → features → unhandled (last).
  protectedBot.use(updateLogger())
  protectedBot.use(accessControl(deps.config))
  protectedBot.use(sequentialize(getSessionKey))
  protectedBot.use(
    session({
      getSessionKey,
      storage: deps.sessionStorage,
      initial: () => ({}),
    }),
  )
  protectedBot.use(i18n.middleware())
  protectedBot.use(setLocaleFromSettings())
  protectedBot.use(startFeature)
  protectedBot.use(settingsFeature)
  protectedBot.use(requireSettings()) // gates everything below (Phase 2+: accounts, categories, unhandled)
  protectedBot.use(accountsFeature)
  protectedBot.use(categoriesFeature)
  // reports' label hears must sit ABOVE transactionsFeature's message:text
  // catch-all (transactions/index.ts:33) — same reason transactions' own hears
  // do (its line-27 comment); below it, the label would hit dontUnderstand.
  protectedBot.use(reportsFeature)
  protectedBot.use(transactionsFeature)
  protectedBot.use(unhandledFeature) // must stay last

  return bot
}

export type Bot = ReturnType<typeof createBot>
