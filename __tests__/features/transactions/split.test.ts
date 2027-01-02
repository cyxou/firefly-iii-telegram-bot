import type { TransactionSplitStore } from '#root/lib/firefly/service.js'
import type { OutgoingRequest } from '../../helpers/bot.js'
import { describe, expect, it } from 'vitest'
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
  testCategory,
} from '../../helpers/bot.js'

const CONFIGURED = defaultSettings({
  fireflyUrl: 'https://ff.example.com',
  fireflyApiUrl: 'https://ff.example.com/api',
  fireflyAccessToken: 'x'.repeat(500),
})

const ERROR_REPLY = 'An error occurred!' // common.errorOccurred (error boundary)
const ADD_SPLIT = '➕ Add split'
const CREATE = '✅ Create'

async function setup() {
  const base = createTestFireflyService({
    accounts: [testAccount('1', 'Checking', { type: 'asset' })],
    categories: [testCategory('1', 'Food'), testCategory('2', 'Rent')],
  })
  // WRAP the fake's store (never override-shadow it): record every store call
  // with its exact payload, then let the fake do its mutating work
  const stores: (TransactionSplitStore | TransactionSplitStore[])[] = []
  const firefly = {
    ...base,
    storeTransaction: (split: TransactionSplitStore | TransactionSplitStore[]) => {
      stores.push(split)
      return base.storeTransaction(split)
    },
  }
  const { bot } = createTestBot({ settings: CONFIGURED, firefly })
  const api = setupMockApi(bot)
  await initializeBot(bot)
  const click = async (label: string) => {
    const btn = findButton(api.getOutgoingRequests(), label)
    if (!btn) throw new Error(`button not found: ${label}`)
    await bot.handleUpdate(generateCallbackQueryUpdate(btn.data, { messageId: btn.messageId }))
  }
  const sendText = async (text: string) => bot.handleUpdate(generateMessageUpdate(text))
  return { bot, api, click, sendText, stores, firefly: base }
}

const last = (api: ReturnType<typeof setupMockApi>, method: string): OutgoingRequest =>
  api
    .getOutgoingRequests()
    .filter((r) => r.method === method)
    .at(-1)!
const text = (req: OutgoingRequest) => (req.payload as { text?: string }).text ?? ''
const keyboard = (req: OutgoingRequest) =>
  ((req.payload as any).reply_markup?.inline_keyboard ?? []) as { text: string }[][]
const buttonLabels = (req: OutgoingRequest) =>
  keyboard(req)
    .flat()
    .map((b) => b.text)

describe('multi-split creation (issue #56)', () => {
  it('"25" → Add split → two splits → ONE store call carrying both; record lists both, no Edit button', async () => {
    const { api, click, sendText, stores, firefly } = await setup()
    await sendText('25')
    expect(buttonLabels(last(api, 'sendMessage'))).toContain(ADD_SPLIT)

    // opt-in: the picker message becomes the split-1 prompt, keyboard cleared
    await click(ADD_SPLIT)
    const prompt = last(api, 'editMessageText')
    expect(text(prompt)).toContain('split 1')
    expect(keyboard(prompt)).toEqual([])

    // every split is typed the same way as a quick add: "description amount"
    await sendText('Beer 5')
    const picker = last(api, 'sendMessage')
    expect(text(picker)).toContain('(split 1)')
    expect(buttonLabels(picker)).toContain('Food')
    for (const label of ['📥 New deposit', '↔️ New transfer', ADD_SPLIT])
      expect(buttonLabels(picker)).not.toContain(label) // group mode: categories only

    await click('Food')
    const summary = last(api, 'sendMessage')
    expect(text(summary)).toContain('5')
    expect(text(summary)).toContain('Beer')
    expect(text(summary)).toContain('Food')
    expect(text(summary)).toContain('25') // the amount that opened the flow is the announced total
    expect(buttonLabels(summary)).toEqual([ADD_SPLIT, CREATE])
    expect(stores).toHaveLength(0) // nothing stored until Create
    const deleted = last(api, 'deleteMessage').payload as { message_id: number }
    expect(deleted.message_id).toBe(picker.resultMessageId) // the picker message goes away

    // split 2: the summary message itself becomes the prompt, keyboard kept
    await click(ADD_SPLIT)
    const prompt2 = last(api, 'editMessageText')
    expect(text(prompt2)).toContain('split 2')
    expect((prompt2.payload as { message_id: number }).message_id).toBe(summary.resultMessageId)
    expect(buttonLabels(prompt2)).toEqual([ADD_SPLIT, CREATE]) // markup-less edit: the menu lib re-injects the keyboard

    await sendText('Rent_2 15')
    await click('Rent')
    const summary2 = last(api, 'editMessageText')
    expect(text(summary2)).toContain('15')
    expect(text(summary2)).toContain('Rent\\_2') // user values escaped (legacy Markdown)
    expect((summary2.payload as { message_id: number }).message_id).toBe(summary.resultMessageId) // in place

    await click(CREATE)
    expect(stores).toHaveLength(1)
    const splits = stores[0] as TransactionSplitStore[]
    expect(splits).toHaveLength(2)
    expect(splits.map((s) => [s.amount, s.description, s.category_id, s.type])).toEqual([
      ['5', 'Beer', '1', 'withdrawal'],
      ['15', 'Rent_2', '2', 'withdrawal'],
    ])
    expect(splits[0]!.date).toBe(splits[1]!.date)
    expect(splits[0]!.source_id).toBe('1')

    // record: every split listed, same message as the summary, NO Edit button
    const record = last(api, 'editMessageText')
    expect((record.payload as { message_id: number }).message_id).toBe(summary.resultMessageId)
    expect(text(record)).toContain('Beer')
    expect(text(record)).toContain('Rent\\_2')
    expect(text(record)).toContain('Checking')
    expect(buttonLabels(record)).not.toContain('✏️ Edit')

    const created = await firefly.listTransactions(
      'withdrawal' as never,
      '2000-01-01',
      '2999-12-31',
    )
    expect(created).toHaveLength(1)
    expect(created[0]!.attributes.transactions).toHaveLength(2)
  })

  it('garbage at the split prompt → retry hint, nothing stored, flow alive', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('not a number')
    expect(text(last(api, 'sendMessage'))).toContain('amount should be a number')
    expect(stores).toHaveLength(0)
    await sendText('Beer 5')
    expect(buttonLabels(last(api, 'sendMessage'))).toContain('Food') // still in the flow
  })

  it('Create while a split prompt is pending submits the completed splits and ends the flow', async () => {
    const { click, sendText, stores, firefly } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await click(ADD_SPLIT) // prompt for split 2 shown on the summary message
    await click(CREATE) // the user changes their mind
    expect(stores).toHaveLength(1)
    expect(stores[0]).toHaveLength(1)
    // the flow is gone: the next text is a fresh quick transaction, not split 2
    await sendText('Wine 15')
    expect(stores).toHaveLength(2)
    expect(Array.isArray(stores[1])).toBe(false) // a single split object
    expect(
      await firefly.listTransactions('withdrawal' as never, '2000-01-01', '2999-12-31'),
    ).toHaveLength(2)
  })

  it('stale Create after the flow ended → clean error edit, no store', async () => {
    const { api, bot, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await bot.handleUpdate(generateMessageUpdate('Stuff 9')) // a new add wins: txnFlow cleared
    await click(CREATE)
    const edit = last(api, 'editMessageText')
    expect(text(edit)).toBe(ERROR_REPLY)
    expect(keyboard(edit)).toEqual([])
    expect(stores).toHaveLength(1) // only the quick one
  })
})
