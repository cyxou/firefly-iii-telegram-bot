// /widget end to end through the real middleware chain: the send, the
// stateless widget_query flow (answer → persist), and the never-leave-a-
// query-unanswered rule (Telegram times the widget out after 15 s).
import { randomBytes } from 'node:crypto'
import dayjs from 'dayjs'
import { MemorySessionStorage } from 'grammy'
import { describe, expect, it } from 'vitest'
import type { SessionData } from '#root/bot/context.js'
import { defaultSettings } from '#root/lib/settings-store.js'
import type { OutgoingRequest } from '../../helpers/bot.js'
import {
  createTestBot,
  createTestFireflyService,
  generateMessageUpdate,
  generateWidgetQueryUpdate,
  initializeBot,
  setupMockApi,
} from '../../helpers/bot.js'

const CONFIGURED = defaultSettings({
  fireflyUrl: 'https://ff.example.com',
  fireflyApiUrl: 'https://ff.example.com/api',
  fireflyAccessToken: 'x'.repeat(500),
})

const MONTH_FIXTURES = {
  incomeTotals: [{ currency: 'EUR', amount: 4200 }],
  expenseTotals: [{ currency: 'EUR', amount: -2871.35 }],
  expenseByCategory: [
    { name: 'Rent', currency: 'EUR', amount: 550 },
    { name: 'Groceries', currency: 'EUR', amount: 612.4 },
  ],
  netWorth: [{ currency: 'EUR', amount: 1328.65 }],
  budgetRows: [
    { name: 'Groceries', currency: 'EUR', limit: 700, spent: 612.4 },
    { name: 'Fun', currency: 'EUR', limit: null, spent: 90 },
  ],
} satisfies Parameters<typeof createTestFireflyService>[0]

async function setup(
  fixtures: Parameters<typeof createTestFireflyService>[0] = MONTH_FIXTURES,
  overrides: Parameters<typeof createTestFireflyService>[1] = {},
) {
  // ONE fake closed over the whole test (project memory: the bot calls
  // deps.firefly(settings) per update — an inline factory would reset state)
  const firefly = createTestFireflyService(fixtures, overrides)
  const { bot } = createTestBot({ settings: CONFIGURED, firefly })
  const api = setupMockApi(bot)
  await initializeBot(bot)
  const requests = () => api.getOutgoingRequests()
  const sendWidgetRequest = () =>
    requests().find((r) => r.method === 'sendWidget') as
      | (OutgoingRequest & {
          payload: {
            chat_id?: number
            html: string
            caption?: string
            chat_data?: string
            allow_queries?: boolean
          }
          resultMessageId?: number
        })
      | undefined
  const widget = async () => {
    await bot.handleUpdate(generateMessageUpdate('/widget', { isCommand: true }))
    const sent = sendWidgetRequest()
    if (!sent) throw new Error('sendWidget was not called')
    return sent
  }
  const tap = (data: string, messageId: number) =>
    bot.handleUpdate(generateWidgetQueryUpdate(data, { messageId }))
  const answers = () => requests().filter((r) => r.method === 'answerWidgetQuery')
  return { bot, requests, widget, tap, answers }
}

describe('reports widget', () => {
  it('/widget sends a querying widget with a valid ≤1024 B state and a caption', async () => {
    const { widget } = await setup()
    const sent = await widget()
    // ctx.replyWithWidget targets the chat the command came from
    expect(sent.payload.chat_id).toBe(1111111)
    expect(sent.payload.allow_queries).toBe(true)
    expect(sent.payload.caption).toBeTypeOf('string')
    expect(sent.payload.html).toContain('TelegramWidget')
    const state = JSON.parse(sent.payload.chat_data!)
    expect(state.v).toBe('monthly')
    expect(state.d).toBe(dayjs().format('YYYY-MM'))
    expect(state.s).toEqual([['EUR', 4200, 2871.35]])
    // descending category cap, byte budget
    expect(state.c[0]).toEqual(['Groceries', 612.4])
    expect(Buffer.byteLength(sent.payload.chat_data!, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('caps categories at 8 so the state stays inside its byte budget', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: `Cat ${i}`,
      currency: 'EUR',
      amount: 100 + i,
    }))
    const { widget } = await setup({ ...MONTH_FIXTURES, expenseByCategory: many })
    const sent = await widget()
    const state = JSON.parse(sent.payload.chat_data!)
    expect(state.c).toHaveLength(8)
    expect(state.c[0]).toEqual(['Cat 29', 129])
    expect(Buffer.byteLength(sent.payload.chat_data!, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('answers a view request with fresh data, then persists the state (in order)', async () => {
    const { requests, widget, tap, answers } = await setup()
    const sent = await widget()
    await tap(`v:trend@${dayjs().format('YYYY-MM')}`, sent.resultMessageId!)

    expect(answers()).toHaveLength(1)
    const answerPayload = answers()[0]!.payload as { widget_query_id: string; data?: string }
    const state = JSON.parse(answerPayload.data!)
    expect(state.v).toBe('trend')
    expect(state.m).toHaveLength(6) // fixed 6-month window
    expect(state.cur).toBe('EUR')

    const edit = requests().find((r) => r.method === 'editMessageWidgetData')
    // ctx.editMessageWidgetData derives the target from the query itself
    expect(edit?.payload).toEqual({
      chat_id: 1111111,
      message_id: sent.resultMessageId,
      chat_data: answerPayload.data,
    })
    // the guide's rule: answer first (instant redraw), commit the state after
    expect(requests().indexOf(answers()[0]!)).toBeLessThan(requests().indexOf(edit!))
  })

  it('answers with {e:…} when Firefly fails — never leaves a query unanswered', async () => {
    // break only the networth view (getNetWorth/listAccounts) so the monthly
    // /widget send itself still succeeds
    const { widget, tap, answers } = await setup(MONTH_FIXTURES, {
      getNetWorth: async () => {
        throw new Error('boom')
      },
    })
    const sent = await widget()
    await tap(`v:networth@${dayjs().format('YYYY-MM')}`, sent.resultMessageId!)
    expect(answers()).toHaveLength(1)
    expect((answers()[0]!.payload as { data?: string }).data).toContain('"e"')
  })

  it('answers garbage request data with an error payload', async () => {
    const { widget, tap, answers } = await setup()
    const sent = await widget()
    await tap('not-a-widget-payload', sent.resultMessageId!)
    expect(answers()).toHaveLength(1)
    expect((answers()[0]!.payload as { data?: string }).data).toContain('"e"')
  })

  it('trims per-currency rows when many currencies push the state over budget', async () => {
    const incomeTotals = Array.from({ length: 60 }, (_, i) => ({
      currency: `CUR${String(i).padStart(2, '0')}`,
      amount: 1000 + i,
    }))
    const expenseTotals = incomeTotals.map((t, i) => ({
      currency: t.currency,
      amount: -(500 + i),
    }))
    const { widget } = await setup({ ...MONTH_FIXTURES, incomeTotals, expenseTotals })
    const sent = await widget()
    const state = JSON.parse(sent.payload.chat_data!)
    expect(state.s.length).toBeLessThan(60) // trimmed, not capped upstream
    expect(Buffer.byteLength(sent.payload.chat_data!, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('caps list names so long Firefly names cannot bust the state budget', async () => {
    const { widget } = await setup({
      ...MONTH_FIXTURES,
      expenseByCategory: [{ name: 'N'.repeat(300), currency: 'EUR', amount: 100 }],
    })
    const sent = await widget()
    const state = JSON.parse(sent.payload.chat_data!)
    expect(state.c[0]![0]).toHaveLength(24)
    expect(Buffer.byteLength(sent.payload.chat_data!, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('refuses to send a widget whose html busts the size budget (huge fireflyUrl)', async () => {
    // random hex ≈ incompressible under zlib-9: a 10 KB URL clears the raw
    // budget but busts the 4096 B compressed one
    const fireflyUrl = `https://ff.example.com/${randomBytes(5200).toString('hex')}`
    const { bot } = createTestBot({
      settings: { ...CONFIGURED, fireflyUrl },
      firefly: createTestFireflyService(MONTH_FIXTURES),
    })
    const api = setupMockApi(bot)
    await initializeBot(bot)
    await bot.handleUpdate(generateMessageUpdate('/widget', { isCommand: true }))
    const methods = api.getOutgoingRequests().map((r) => r.method)
    expect(methods).not.toContain('sendWidget')
    expect(methods).toContain('sendMessage') // errorOccurred reply, not a Telegram rejection
  })

  it('answers a widget query even when the failure predates the reports feature', async () => {
    // A dead session store throws inside the session middleware — above every
    // feature, inside the error boundary. errorHandler is the last line of
    // defense for the 15 s answer rule.
    const sessionStorage = new MemorySessionStorage<SessionData>()
    sessionStorage.read = () => {
      throw new Error('redis down')
    }
    const { bot } = createTestBot({
      settings: CONFIGURED,
      sessionStorage,
      firefly: createTestFireflyService(MONTH_FIXTURES),
    })
    const api = setupMockApi(bot)
    await initializeBot(bot)
    await bot.handleUpdate(generateWidgetQueryUpdate('v:monthly@2026-01'))

    const answers = api.getOutgoingRequests().filter((r) => r.method === 'answerWidgetQuery')
    expect(answers).toHaveLength(1)
    expect(answers[0]!.payload).toEqual({
      widget_query_id: '8123456789',
      data: '{"e":"error"}',
    })
  })

  it('holds widget queries to the allowlist — a stranger gets nothing', async () => {
    // The tapper is ctx.from, derived by grammY from widget_query.from: the
    // access check must see the user who tapped, not skip for lack of a sender
    const { bot } = createTestBot({
      settings: CONFIGURED,
      config: { allowedUserIds: [1111111] },
      firefly: createTestFireflyService(MONTH_FIXTURES),
    })
    const api = setupMockApi(bot)
    await initializeBot(bot)
    await bot.handleUpdate(generateWidgetQueryUpdate('v:monthly@2026-01', { userId: 2222222 }))

    expect(api.getOutgoingRequests()).toEqual([]) // no answer, no data
  })
})
