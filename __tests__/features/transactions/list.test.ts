import dayjs from 'dayjs'
import { describe, expect, it } from 'vitest'
import { i18n } from '#root/bot/i18n.js'
import { defaultSettings } from '#root/lib/settings-store.js'
import {
  createTestBot,
  createTestFireflyService,
  findButton,
  generateCallbackQueryUpdate,
  generateMessageUpdate,
  getLastRichMarkdown,
  initializeBot,
  setupMockApi,
  testTransaction,
} from '../../helpers/bot.js'

const CONFIGURED = defaultSettings({
  fireflyUrl: 'https://ff.example.com',
  fireflyApiUrl: 'https://ff.example.com/api',
  fireflyAccessToken: 'x'.repeat(500),
})

const TODAY = dayjs().format('YYYY-MM-DD')

async function setup(
  transactions = [
    testTransaction('Coffee', {
      type: 'withdrawal',
      amount: '4.5',
      date: `${TODAY}T08:30:00+00:00`,
    }),
    testTransaction('Salary', { type: 'deposit', amount: '1000', date: `${TODAY}T09:00:00+00:00` }),
    testTransaction('To savings', {
      type: 'transfer',
      amount: '200',
      date: `${TODAY}T10:00:00+00:00`,
    }),
  ],
) {
  const { bot } = createTestBot({
    settings: CONFIGURED,
    firefly: createTestFireflyService({ transactions }),
  })
  const api = setupMockApi(bot)
  await initializeBot(bot)
  const click = async (label: string) => {
    const btn = findButton(api.getOutgoingRequests(), label)
    if (!btn) throw new Error(`button not found: ${label}`)
    await bot.handleUpdate(generateCallbackQueryUpdate(btn.data, { messageId: btn.messageId }))
  }
  return { bot, api, click }
}

function sendTransactionsLabel(bot: Awaited<ReturnType<typeof setup>>['bot']) {
  return bot.handleUpdate(generateMessageUpdate(i18n.t('en', 'labels.TRANSACTIONS')))
}

describe('transactions list', () => {
  it('tRANSACTIONS label → withdrawals today as a rich table, reversed, with sums', async () => {
    const { bot, api } = await setup()
    await sendTransactionsLabel(bot)
    const markdown = getLastRichMarkdown(api.getOutgoingRequests())!
    expect(markdown).toContain('Coffee')
    expect(markdown).not.toContain('Salary')
    expect(markdown).toContain('| 4.50 $ |')
    expect(markdown).toContain('|  | SUM | 4.50 $ |')
  })

  it('multi-currency sums stay on one line — rich markdown collapses \\n paragraphs', async () => {
    const { bot, api } = await setup([
      testTransaction('Coffee', { amount: '4.5', date: `${TODAY}T08:30:00+00:00` }),
      testTransaction('Pizza', {
        amount: '10',
        currencySymbol: '€',
        date: `${TODAY}T09:00:00+00:00`,
      }),
    ])
    await sendTransactionsLabel(bot)
    const markdown = getLastRichMarkdown(api.getOutgoingRequests())!
    // single \n collapses to a space in prose and cannot appear in a cell —
    // sums must not rely on it; currency order follows the table (newest first)
    expect(markdown).toContain(`|  | SUM | 10.00 €, 4.50 $ |`)
  })

  // epic ewm piece 2: a split group is one row with the group total, not its first split
  it('split group → one row with the group total and every description; the SUM counts it once', async () => {
    const date = `${TODAY}T08:30:00+00:00`
    const first = testTransaction('Groceries', { amount: '10', date })
    const group = {
      ...first,
      attributes: {
        transactions: [
          { ...first.attributes.transactions![0]!, amount: '10', description: 'Groceries' },
          { description: 'Beer', type: 'withdrawal', amount: '5', currency_symbol: '$', date },
          { description: 'N/A', type: 'withdrawal', amount: '2.5', currency_symbol: '$', date },
        ],
      },
    } as unknown as typeof first
    const { bot, api } = await setup([group])
    await sendTransactionsLabel(bot)
    const markdown = getLastRichMarkdown(api.getOutgoingRequests())!
    expect(markdown.match(/Groceries/g)).toHaveLength(1) // one row
    expect(markdown).toContain('Groceries, Beer')
    expect(markdown).not.toContain('N/A')
    expect(markdown).toContain('| 17.50 $ |')
    expect(markdown).toContain('|  | SUM | 17.50 $ |')
  })

  it('three type tabs, active disabled — the SHOW_TRANSFERS bug is fixed by construction', async () => {
    const { bot, api, click } = await setup()
    await sendTransactionsLabel(bot)
    // switch to deposits
    await click(i18n.t('en', 'labels.SHOW_DEPOSITS'))
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    const markdown = (edit.payload as any).rich_message.markdown as string
    expect(markdown).toContain('Salary')
    expect(markdown).not.toContain('Coffee')
    // THE regression (v1 deposit view's Transfers button passed type=Withdrawal):
    const btn = findButton(api.getOutgoingRequests(), i18n.t('en', 'labels.SHOW_TRANSFERS'))!
    expect(btn.data).toContain('transfer|')
    await click(i18n.t('en', 'labels.SHOW_TRANSFERS'))
    const transferEdit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect(((transferEdit.payload as any).rich_message as { markdown: string }).markdown).toContain(
      'To savings',
    )
    // transfer view shows no total row (v1 behavior)
    expect(
      ((transferEdit.payload as any).rich_message as { markdown: string }).markdown,
    ).not.toContain('|  | SUM |')
  })

  it('day navigation: << edits to yesterday and back', async () => {
    const { bot, api, click } = await setup()
    await sendTransactionsLabel(bot)
    const prevLabel = `<< ${dayjs(TODAY).subtract(1, 'day').format('ll')}`
    await click(prevLabel)
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    const markdown = (edit.payload as any).rich_message.markdown as string
    expect(markdown).toContain(dayjs(TODAY).subtract(1, 'day').format('LL'))
    expect(markdown).toContain('No transactions')
  })

  it('#80: keyboard re-opens today after navigating away; tab sticky, navigation intact', async () => {
    const yesterday = dayjs(TODAY).subtract(1, 'day')
    const { bot, api, click } = await setup()
    // issue repro: open the list, switch tab, navigate a day back — this leaves
    // the last-viewed day in the session (lists.transactions.date)
    await sendTransactionsLabel(bot)
    await click(i18n.t('en', 'labels.SHOW_DEPOSITS'))
    await click(`<< ${yesterday.format('ll')}`)
    const back = getLastRichMarkdown(api.getOutgoingRequests())!
    expect(back).toContain(yesterday.format('LL'))
    expect(back).toContain('No transactions')
    // the keyboard must open today, not that day — and keep the tab
    await sendTransactionsLabel(bot)
    const reopened = getLastRichMarkdown(api.getOutgoingRequests())!
    expect(reopened).toContain(dayjs(TODAY).format('LL'))
    expect(reopened).toContain('Salary')
    expect(reopened).not.toContain('Coffee')
    // in-list navigation still moves the session day, from the re-opened list
    await click(`<< ${yesterday.format('ll')}`)
    expect(getLastRichMarkdown(api.getOutgoingRequests())).toContain(yesterday.format('LL'))
    await click(`${dayjs(TODAY).format('ll')} >>`)
    expect(getLastRichMarkdown(api.getOutgoingRequests())).toContain('Salary')
  })

  it('dONE deletes the list message', async () => {
    const { bot, api, click } = await setup()
    await sendTransactionsLabel(bot)
    const send = api.getOutgoingRequests().find((r) => r.method === 'sendRichMessage')!
    await click(i18n.t('en', 'labels.DONE'))
    const del = api.getOutgoingRequests().find((r) => r.method === 'deleteMessage')!
    expect((del.payload as any).message_id).toBe(send.resultMessageId)
  })
})
