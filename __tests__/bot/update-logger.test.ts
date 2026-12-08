import type { Update } from '@grammyjs/types'
import type { UserSettings } from '#root/lib/settings-store.js'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { i18n } from '#root/bot/i18n.js'
import { defaultSettings } from '#root/lib/settings-store.js'
import {
  createTestBot,
  findButton,
  generateCallbackQueryUpdate,
  generateMessageUpdate,
  initializeBot,
  setupMockApi,
} from '../helpers/bot.js'

describe('updateLogger middleware', () => {
  it('traces update, bot API calls, and elapsed at debug level', async () => {
    const lines: string[] = []
    const logger = pino(
      { level: 'debug' },
      {
        write: (line: string) => lines.push(line),
      },
    )

    const { bot } = createTestBot({ logger })
    setupMockApi(bot)
    await initializeBot(bot)
    await bot.handleUpdate(generateMessageUpdate('/start', { isCommand: true }))

    const msgs = lines.map((l) => JSON.parse(l).msg)
    expect(msgs).toContain('Update received')
    expect(msgs).toContain('Update processed')
    // the /start reply went through the traced api
    expect(lines.some((l) => l.includes('"method":"sendMessage"'))).toBe(true)
    // update payload is included (message text)
    expect(lines.find((l) => l.includes('Update received'))).toContain('/start')
  })

  // A bot whose debug trace is captured line by line.
  async function tracedBot(settings?: UserSettings) {
    const lines: string[] = []
    const updates: Update[] = []
    const { bot, settingsStore } = createTestBot({
      logger: pino({ level: 'debug' }, { write: (line: string) => lines.push(line) }),
      settings,
    })
    const api = setupMockApi(bot)
    await initializeBot(bot)
    const handle = (update: Update) => {
      updates.push(update)
      return bot.handleUpdate(update)
    }
    const send = (text: string, isCommand = false) =>
      handle(generateMessageUpdate(text, { isCommand }))
    const click = async (label: string) => {
      const btn = findButton(api.getOutgoingRequests(), label)
      if (!btn) throw new Error(`button not found: ${label}`)
      await handle(generateCallbackQueryUpdate(btn.data, { messageId: btn.messageId }))
    }
    const received = () =>
      lines
        .filter((line) => JSON.parse(line).msg === 'Update received')
        .map((line) => JSON.parse(line).update)
    return { bot, settingsStore, api, lines, updates, send, click, received }
  }

  it('masks an access token pasted into the settings flow', async () => {
    // The stored URL carries a 40-character label: the settings screen sends it
    // verbatim, the trace copy would mask it.
    const { api, settingsStore, lines, send, click, received } = await tracedBot(
      defaultSettings({ fireflyUrl: `https://ff.example.com/${'u'.repeat(40)}` }),
    )
    // JWT-shaped and obviously fake: three dot-separated base64url runs
    const runs = ['FAKE-TOKEN_', 'NOT-A-REAL_', 'SECRET-HERE_'].map((part) => part.repeat(20))
    const token = runs.join('.')
    await send('/settings', true)
    await click(i18n.t('en', 'labels.FIREFLY_ACCESS_TOKEN_BUTTON'))
    await send(token)

    // nothing of any run survives, not even a 20-character slice of it
    const trace = lines.join('\n')
    for (const run of runs)
      for (let at = 0; at + 20 <= run.length; at++)
        expect(trace).not.toContain(run.slice(at, at + 20))
    expect(received().at(-1).message.text).toBe('[redacted].[redacted].[redacted]')
    // the masked copy never leaves the trace: the store and Telegram get the original
    expect((await settingsStore.get(1111111))?.fireflyAccessToken).toBe(token)
    expect(JSON.stringify(api.getOutgoingRequests())).not.toContain('[redacted]')
  })

  it('leaves ordinary traffic verbatim', async () => {
    const { updates, send, click, received } = await tracedBot()
    await send('/settings', true)
    await send('Groceries 10') // quick-add text
    await click(i18n.t('en', 'labels.FIREFLY_ACCESS_TOKEN_BUTTON')) // a real callback query

    // whole updates, text and callback data included (update_id is stripped by the middleware)
    expect(received()).toEqual(updates.map((update) => ({ ...update, update_id: undefined })))
  })

  it('traces a self-referencing update without throwing', async () => {
    const { bot, received } = await tracedBot()
    const update = generateMessageUpdate('loop')
    const shared = { note: 'logged twice' }
    Object.assign(update.message!, { loop: update.message, first: shared, second: shared })

    await bot.handleUpdate(update)

    expect(received()).toHaveLength(1)
    const { message } = received()[0]
    expect(message.loop).toBe('[Circular]')
    // an object merely referenced twice is logged in full both times
    expect(message.first).toEqual(shared)
    expect(message.second).toEqual(shared)
  })
})
