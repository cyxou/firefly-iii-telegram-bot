import type { EnvConfig } from '#root/lib/settings-store.js'
import process from 'node:process'
import * as v from 'valibot'
import { ENV_SETTING_ENTRIES } from '#root/lib/settings-store.js'
import { logger } from '#root/logger.js'

// Schema keys are env-var names: createConfig accepts a raw env-shaped record
// (`createConfig(process.env)` just works). Transforms that change the type
// (string -> number[] / boolean) wrap their optional INSIDE the pipe, because
// v.optional's default is typed against the wrapped schema's input type.
// Env-seeded user settings are not listed here: they come from ENV_SETTINGS.
const configSchema = v.object({
  BOT_TOKEN: v.pipe(v.string(), v.regex(/^\d+:[\w-]+$/, 'Invalid BOT_TOKEN')),
  ALLOWED_TG_USER_IDS: v.pipe(
    v.optional(v.string(), ''),
    v.transform((s) =>
      s
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => !Number.isNaN(n) && n !== 0),
    ),
  ),
  DISABLE_UNAUTHORIZED_USER_LOG: v.pipe(
    v.optional(v.string(), ''),
    v.transform((s) => s === 'true'),
  ),
  REDIS_URL: v.optional(v.string(), 'redis://localhost:6379'),
  LOG_LEVEL: v.optional(v.string(), 'info'),
})

export function createConfig(
  input: Record<string, string | undefined>,
  warn: (message: string) => void = () => {},
) {
  const p = v.parse(configSchema, input)
  const env = {} as Record<keyof EnvConfig, string>
  for (const [field, row] of ENV_SETTING_ENTRIES) {
    const key = (row.configKey ?? field) as keyof EnvConfig
    // .example.env ships blank values; a stray space must not read as configured
    const raw = input[row.env]?.trim() || undefined
    const parsed = v.safeParse(row.schema, raw)
    if (parsed.success) env[key] = parsed.output
    else if (row.fallback !== undefined) {
      warn(`Invalid ${row.env}=${JSON.stringify(raw)} — using ${JSON.stringify(row.fallback)}`)
      env[key] = row.fallback
    } else v.parse(row.schema, raw) // throws the valibot issue
  }
  for (const [field, row] of ENV_SETTING_ENTRIES) {
    if (row.derive) env[(row.configKey ?? field) as keyof EnvConfig] = row.derive(env)
  }
  return {
    botToken: p.BOT_TOKEN,
    allowedUserIds: p.ALLOWED_TG_USER_IDS,
    disableUnauthorizedUserLog: p.DISABLE_UNAUTHORIZED_USER_LOG,
    redisUrl: p.REDIS_URL,
    logLevel: p.LOG_LEVEL,
    ...env,
  }
}

export type Config = ReturnType<typeof createConfig>

export const config = loadConfigFromEnv()

function loadConfigFromEnv(): Config {
  try {
    process.loadEnvFile()
  } catch {
    // no .env file — CI provides env directly
  }
  return createConfig(process.env, (message) => logger.warn(message))
}
