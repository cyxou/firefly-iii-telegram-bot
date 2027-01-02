import type { Middleware } from 'grammy'
import type { Context } from '#root/bot/context.js'
import dayjs from 'dayjs'
import { locales } from '#root/bot/i18n.js'

// The language of record lives in the durable settings store, not the session
// (v1 kept it in session.userSettings.language).
export function setLocaleFromSettings(): Middleware<Context> {
  return async (ctx, next) => {
    // DEFAULT_LANGUAGE: the deployment default for a user who never chose one
    const defaultLocale = ctx.config.defaultLanguage
    const locale = ctx.settings?.language ?? defaultLocale
    ctx.i18n.locale(locales.includes(locale as any) ? locale : defaultLocale)
    dayjs.locale(ctx.i18n.locale())
    await next()
  }
}
