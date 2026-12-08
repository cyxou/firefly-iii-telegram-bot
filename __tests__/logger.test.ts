import type { LoggerOptions } from 'pino'
import type { Logger } from '#root/logger.js'
import { AxiosError, default as axios } from 'axios'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { i18n } from '#root/bot/i18n.js'
import { defaultSettings } from '#root/lib/settings-store.js'
import { loggerOptions } from '#root/logger.js'
import {
  createTestBot,
  createTestFireflyService,
  generateMessageUpdate,
  initializeBot,
  setupMockApi,
} from './helpers/bot.js'

// Obviously fake — never a real token.
const MARKER = 'FAKE-TOKEN-aa11bb22cc33'
const ABOUT_URL = 'https://firefly.invalid/api/v1/about'

// A Firefly call failing with a 5xx. axios builds the request config (bearer
// token included); the adapter stubs the wire — no network — and rejects the
// way the http adapter does. resErrorInterceptor has no mapping for it, so
// this is the raw error that reaches the log sites.
function httpFailure(): Promise<never> {
  return axios.get(ABOUT_URL, {
    headers: { Authorization: `Bearer ${MARKER}` },
    adapter: (config) =>
      Promise.reject(
        new AxiosError(
          'Request failed with status code 500',
          AxiosError.ERR_BAD_RESPONSE,
          config,
          {},
          { data: {}, status: 500, statusText: 'Internal Server Error', headers: {}, config },
        ),
      ),
  }) as Promise<never> // the stub always rejects; axios types the call as resolving
}

function capture(options: LoggerOptions = loggerOptions) {
  const lines: string[] = []
  // a copy: pino adds defaults to the object it is handed
  const logger = pino({ ...options }, { write: (line: string) => lines.push(line) })
  return { lines, logger }
}

// Both forms the code base logs errors in: a merging object ({ err } — the
// error boundary, settings, categories) and the bare first argument (main.ts).
function logBoth(logger: Logger, err: unknown) {
  logger.error({ err }, 'Error while handling update')
  logger.error(err)
}

describe('logger err serializer', () => {
  it.each(['merging object', 'bare argument'] as const)(
    'never logs the token of an HTTP-client error passed as %s',
    async (form) => {
      const err = await httpFailure().catch((error: unknown) => error)
      const { lines, logger } = capture()
      if (form === 'merging object') logger.error({ err }, 'Error while handling update')
      else logger.error(err)

      expect(lines.length).toBeGreaterThan(0)
      expect(lines.join('\n')).not.toContain(MARKER)
    },
  )

  it('still says which call failed', async () => {
    const { lines, logger } = capture()
    logBoth(logger, await httpFailure().catch((error: unknown) => error))

    expect(lines).toHaveLength(2) // one line per form
    for (const line of lines) {
      const { err } = JSON.parse(line)
      expect(err).toMatchObject({
        type: 'AxiosError',
        message: 'Request failed with status code 500',
        code: 'ERR_BAD_RESPONSE',
        status: 500,
        method: 'get',
        url: ABOUT_URL,
      })
      expect(err.stack).toContain('AxiosError')
      // allow-list only: no config, no headers, no request or response objects
      expect(Object.keys(err).sort()).toEqual([
        'code',
        'message',
        'method',
        'stack',
        'status',
        'type',
        'url',
      ])
    }
  })

  it('logs a plain Error exactly as pino does by default', () => {
    const production = capture()
    const stock = capture({})
    // carries an extra enumerable property: still copied, like pino does
    const error = Object.assign(new Error('boom'), { code: 'E_BOOM' })
    for (const logger of [production.logger, stock.logger]) logBoth(logger, error)

    const withoutTime = (lines: string[]) =>
      lines.map((line) => {
        const parsed = JSON.parse(line)
        delete parsed.time // the only field that may differ
        return parsed
      })
    const logged = withoutTime(production.lines)
    expect(logged).toEqual(withoutTime(stock.lines))
    expect(logged[0].err).toMatchObject({ type: 'Error', message: 'boom', code: 'E_BOOM' })
    expect(logged[0].err.stack).toContain('boom')
  })
})

describe('error boundary', () => {
  it('logs no token when a Firefly call fails with an HTTP error', async () => {
    const { lines, logger } = capture()
    const { bot } = createTestBot({
      logger,
      settings: defaultSettings({
        fireflyUrl: 'https://ff.example.com',
        fireflyApiUrl: 'https://ff.example.com/api',
        fireflyAccessToken: MARKER,
      }),
      firefly: createTestFireflyService({}, { listAccounts: () => httpFailure() }),
    })
    setupMockApi(bot)
    await initializeBot(bot)

    await bot.handleUpdate(generateMessageUpdate(i18n.t('en', 'labels.ACCOUNTS')))

    const boundary = lines.find((line) => line.includes('Error while handling update'))
    expect(boundary).toBeDefined()
    // the axios error itself reached the boundary, not some other failure
    expect(JSON.parse(boundary!).err).toMatchObject({
      type: 'AxiosError',
      message: 'Request failed with status code 500',
      status: 500,
    })
    expect(lines.join('\n')).not.toContain(MARKER)
  })
})
