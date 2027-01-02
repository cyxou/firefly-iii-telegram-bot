import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'

export const locales = ['ru', 'it', 'en', 'es'] as const
export const DEFAULT_LANGUAGE = 'en'

export interface AccountRef {
  id: string
  type: string
  name: string
}

export interface UserSettings {
  fireflyUrl: string
  fireflyApiUrl: string
  fireflyAccessToken: string
  defaultSourceAccount: AccountRef
  defaultDestinationAccount: AccountRef
  language: string
}

// One declaration per env-seeded user setting, keyed by UserSettings field.
// createConfig() parses each row into a Config field and bot/index.ts turns
// that into the env seed and into the drop-on-save rule, so a new setting is
// one row here plus a line in .example.env and the README — nothing else.
// Methods are declared method-style on purpose: loops see rows as
// AnyEnvSetting, and strict parameter contravariance would reject that.
export interface EnvSetting<F extends keyof UserSettings, T extends string = string> {
  env: string
  /** parses the raw value ('' counts as unset) */
  schema: v.GenericSchema<unknown, T>
  /** Config field the parsed value lands in; the UserSettings field unless set */
  configKey?: string
  /** Config value -> UserSettings field (identity unless set) */
  to?(value: T): UserSettings[F]
  /** equality for the drop-on-save rule (Object.is unless set) */
  equals?(a: UserSettings[F] | undefined, b: UserSettings[F] | undefined): boolean
  /** computed from the already-parsed values instead of read (FIREFLY_API_URL) */
  derive?(values: Record<string, string>): string
  /** invalid value: warn at boot and use this instead of throwing */
  fallback?: T
}

export const ENV_SETTINGS = {
  fireflyUrl: { env: 'FIREFLY_URL', schema: v.optional(v.string(), '') },
  fireflyApiUrl: {
    env: 'FIREFLY_API_URL',
    schema: v.optional(v.string(), ''),
    derive: (values) =>
      values.fireflyApiUrl ||
      (values.fireflyUrl ? `${values.fireflyUrl.replace(/\/+$/, '')}/api` : ''),
  },
  fireflyAccessToken: { env: 'FIREFLY_ACCESS_TOKEN', schema: v.optional(v.string(), '') },
  defaultSourceAccount: {
    env: 'DEFAULT_ASSET_ACCOUNT_ID',
    configKey: 'defaultAssetAccountId' as const,
    schema: v.optional(v.string(), ''),
    // id-only ref (issue #61): name/type hydrate at first use in
    // resolveDefaultAccounts — this runs per update, no API call here
    to: (id) => (id ? { id, name: '', type: 'asset' } : { id: '', name: '', type: '' }),
    // compare by id: the hydrating name must not count as a user choice
    equals: (a, b) => a?.id === b?.id,
  },
  language: {
    env: 'DEFAULT_LANGUAGE',
    configKey: 'defaultLanguage' as const,
    schema: v.optional(v.picklist(locales), DEFAULT_LANGUAGE),
    // cosmetic default: a typo must not take the bot down
    fallback: DEFAULT_LANGUAGE,
  },
} satisfies Partial<{ [F in keyof UserSettings]: EnvSetting<F> }>

type EnvSettingField = keyof typeof ENV_SETTINGS
type AnyEnvSetting = EnvSetting<keyof UserSettings>

// Object.entries loses the key types; every loop over the table goes through this
export const ENV_SETTING_ENTRIES = Object.entries(ENV_SETTINGS) as [
  EnvSettingField,
  AnyEnvSetting,
][]

type ConfigKey<K extends EnvSettingField> = (typeof ENV_SETTINGS)[K] extends {
  configKey: infer K2
}
  ? Exclude<K2, undefined>
  : K

/** The env-seeded part of Config, derived from the table. */
export type EnvConfig = {
  [K in EnvSettingField as ConfigKey<K> & string]: v.InferOutput<(typeof ENV_SETTINGS)[K]['schema']>
}

// The store holds only what the user set themselves — env-seeded credentials
// are merged in at read time (bot/index.ts), never persisted, so rotating the
// deployment's env keeps reaching users who never chose their own.
export interface SettingsStore {
  get: (userId: number) => Promise<Partial<UserSettings> | undefined>
  save: (userId: number, settings: Partial<UserSettings>) => Promise<void>
}

export function defaultSettings(overrides: Partial<UserSettings> = {}): UserSettings {
  return {
    fireflyUrl: '',
    fireflyApiUrl: '',
    fireflyAccessToken: '',
    defaultSourceAccount: { id: '', type: '', name: '' },
    defaultDestinationAccount: { id: '', type: '', name: '' },
    // lib cannot read config: the deployment's DEFAULT_LANGUAGE layers over
    // this in bot/index.ts, and a user with no settings at all reads
    // ctx.config.defaultLanguage (locale middleware)
    language: DEFAULT_LANGUAGE,
    ...overrides,
  }
}

export function createFileSettingsStore(filePath: string): SettingsStore {
  async function readAll(): Promise<Record<string, Partial<UserSettings>>> {
    try {
      return JSON.parse(await readFile(filePath, 'utf8'))
    } catch {
      return {}
    }
  }
  return {
    async get(userId) {
      return (await readAll())[String(userId)]
    },
    async save(userId, settings) {
      const all = await readAll()
      all[String(userId)] = settings
      await mkdir(path.dirname(filePath), { recursive: true })
      await writeFile(filePath, `${JSON.stringify(all, null, 2)}\n`)
    },
  }
}

export function createMemorySettingsStore(seed: Record<number, UserSettings> = {}): SettingsStore {
  const db = new Map<number, Partial<UserSettings>>(
    Object.entries(seed).map(([k, v]) => [Number(k), v]),
  )
  return {
    async get(userId) {
      return db.get(userId)
    },
    async save(userId, settings) {
      db.set(userId, settings)
    },
  }
}
