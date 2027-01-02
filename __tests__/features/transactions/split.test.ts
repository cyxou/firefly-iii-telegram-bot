import type { Update } from '@grammyjs/types'
import type { CategoryRead } from '#root/lib/firefly/service.js'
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
  MockApiError,
  setupMockApi,
  testAccount,
  testCategory,
} from '../../helpers/bot.js'

const CONFIGURED = defaultSettings({
  fireflyUrl: 'https://ff.example.com',
  fireflyApiUrl: 'https://ff.example.com/api',
  fireflyAccessToken: 'x'.repeat(500),
})

const ERROR_REPLY = 'An error occurred!' // common.errorOccurred (staleFlowExit / error boundary)
const ADD_SPLIT = '➕ Add split'
const CREATE = '✅ Create'
const CANCEL = '✖ Cancel'
const GROUP_KEYBOARD = [ADD_SPLIT, CREATE, CANCEL] // the one static keyboard of split mode

async function setup(
  categories: CategoryRead[] = [testCategory('1', 'Food'), testCategory('2', 'Rent')],
) {
  const base = createTestFireflyService({
    accounts: [testAccount('1', 'Checking', { type: 'asset' })],
    categories,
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
const messageId = (req: OutgoingRequest) =>
  (req.payload as { message_id?: number }).message_id ?? req.resultMessageId
const keyboard = (req: OutgoingRequest) =>
  ((req.payload as any).reply_markup?.inline_keyboard ?? []) as { text: string }[][]
const buttonLabels = (req: OutgoingRequest) =>
  keyboard(req)
    .flat()
    .map((b) => b.text)

describe('multi-split creation (issue #56)', () => {
  it('"25" → Add split → two typed splits → ONE store call carrying both; record lists both, no Edit button', async () => {
    const { api, click, sendText, stores, firefly } = await setup()
    await sendText('25')
    expect(buttonLabels(last(api, 'sendMessage'))).toContain(ADD_SPLIT)

    // opt-in: the picker message becomes the split-1 prompt, with the group keyboard
    await click(ADD_SPLIT)
    const prompt = last(api, 'editMessageText')
    expect(text(prompt)).toContain('split 1')
    expect(buttonLabels(prompt)).toEqual(GROUP_KEYBOARD)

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
    expect(buttonLabels(summary)).toEqual(GROUP_KEYBOARD)
    expect(stores).toHaveLength(0) // nothing stored until Create
    expect((last(api, 'deleteMessage').payload as { message_id: number }).message_id).toBe(
      picker.resultMessageId,
    ) // the picker message goes away

    // split 2 is typed WITHOUT pressing ➕: while the group is open, every text is a split
    await sendText('Rent_2 15')
    await click('Rent')
    const summary2 = last(api, 'editMessageText')
    expect(text(summary2)).toContain('15')
    expect(text(summary2)).toContain('Rent\\_2') // user values escaped (legacy Markdown)
    expect(messageId(summary2)).toBe(summary.resultMessageId) // summary edited in place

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
    expect(messageId(record)).toBe(summary.resultMessageId)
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

  it('➕ on the summary is only a prompt: the summary message becomes it, keyboard re-injected', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await click(ADD_SPLIT)
    const prompt2 = last(api, 'editMessageText')
    expect(text(prompt2)).toContain('split 2')
    expect(buttonLabels(prompt2)).toEqual(GROUP_KEYBOARD) // markup-less edit: the menu lib re-injects it
    expect(stores).toHaveLength(0)
    await sendText('Snacks 3')
    expect(text(last(api, 'sendMessage'))).toContain('(split 2)') // the prompt leads to split 2's picker
  })

  // review: a typed message during an unfinished group must never become a
  // standalone transaction nor discard the group (the beads yje / PR #77 class)
  it('text typed while the group is open is a split — never a separate store, group intact', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await sendText('Wine 7') // no ➕ pressed: must NOT be a quick add
    expect(stores).toHaveLength(0)
    expect(text(last(api, 'sendMessage'))).toContain('(split 2)')
    await sendText('15') // amount only: a split too (description N/A), not a fresh slow add
    expect(stores).toHaveLength(0)
    expect(text(last(api, 'sendMessage'))).toContain('(split 2)')
    await click('Rent')
    await click(CREATE)
    expect(stores).toHaveLength(1) // ONE store, the whole group
    expect((stores[0] as TransactionSplitStore[]).map((s) => [s.amount, s.description])).toEqual([
      ['5', 'Beer'],
      ['15', 'N/A'],
    ])
  })

  it('✖ Cancel from the first prompt: nothing stored, the message says so, text input is free again', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    const pickerId = last(api, 'sendMessage').resultMessageId
    await click(ADD_SPLIT)
    await click(CANCEL)
    const cancelled = last(api, 'editMessageText')
    expect(messageId(cancelled)).toBe(pickerId)
    expect(text(cancelled)).toContain('nothing was stored')
    expect(keyboard(cancelled)).toEqual([])
    expect(stores).toHaveLength(0)
    // the flow is gone: the next text is a fresh quick transaction
    await sendText('Beer 5')
    expect(stores).toHaveLength(1)
    expect(Array.isArray(stores[0])).toBe(false)
  })

  // review round 2: a split parks at most once. Two typed splits without a
  // category pick leave two picker messages; each used to park the SAME draft
  // (by reference) → two identical splits, doubled amount.
  it('two pickers for one draft: a pick on each parks ONE split, the second pick is stale', async () => {
    const { bot, api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    const pickerA = findButton(api.getOutgoingRequests(), 'Food')! // message A (means Beer)
    const pickerAMessageId = pickerA.messageId
    await sendText('Chips 3') // draft replaced before picking
    expect(text(last(api, 'sendMessage'))).toContain('(split 1)') // still split 1: nothing parked yet

    await click('Food') // the LATEST keyboard = picker B: parks Chips
    expect(stores).toHaveLength(0)
    expect(text(last(api, 'sendMessage'))).toContain('Chips') // summary shows the parked split
    const summaryId = last(api, 'sendMessage').resultMessageId

    // picker A is still in the chat; its button would re-park the same object
    await bot.handleUpdate(
      generateCallbackQueryUpdate(pickerA.data, { messageId: pickerAMessageId }),
    )
    const stale = last(api, 'editMessageText')
    expect(messageId(stale)).toBe(pickerAMessageId)
    expect(text(stale)).toBe(ERROR_REPLY) // staleFlowExit, nothing parked
    expect(text(last(api, 'editMessageText'))).not.toContain('Beer')

    await click(CREATE)
    expect(stores).toHaveLength(1)
    const splits = stores[0] as TransactionSplitStore[]
    expect(splits).toHaveLength(1)
    expect([splits[0]!.description, splits[0]!.amount, splits[0]!.category_id]).toEqual([
      'Chips',
      '3',
      '1',
    ]) // the second click did not touch the parked split
    expect(messageId(last(api, 'editMessageText'))).toBe(summaryId) // summary → record
  })

  it('✖ Cancel from the summary with a finished split: nothing stored', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    const summaryId = last(api, 'sendMessage').resultMessageId
    await click(CANCEL)
    expect(text(last(api, 'editMessageText'))).toContain('nothing was stored')
    expect(messageId(last(api, 'editMessageText'))).toBe(summaryId)
    expect(stores).toHaveLength(0)
    await sendText('Stuff 9') // free text input again
    expect(stores).toHaveLength(1)
    expect(Array.isArray(stores[0])).toBe(false)
  })

  it('✖ Cancel while a split prompt is pending (➕ pressed): nothing stored', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await click(ADD_SPLIT) // summary → prompt
    await click(CANCEL)
    expect(text(last(api, 'editMessageText'))).toContain('nothing was stored')
    expect(stores).toHaveLength(0)
  })

  // review: a summary left over from an earlier flow can be clicked while this one has no split yet
  it('Create with zero finished splits: toast only, no API call, the flow stays alive', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await click(CREATE) // the first prompt carries Create too (one static keyboard)
    expect(stores).toHaveLength(0)
    // the menu lib sends its own empty answerCallbackQuery after the handler: find ours
    const toast = api
      .getOutgoingRequests()
      .find((r) => r.method === 'answerCallbackQuery' && (r.payload as { text?: string }).text)
    expect(toast && (toast.payload as { text?: string }).text).toContain('Add at least one split')
    await sendText('Beer 5') // still in split mode
    expect(stores).toHaveLength(0)
    expect(text(last(api, 'sendMessage'))).toContain('(split 1)')
  })

  it('garbage while the group is open → retry hint, nothing stored, flow alive', async () => {
    const { api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('not a number')
    expect(text(last(api, 'sendMessage'))).toContain('amount should be a number')
    expect(stores).toHaveLength(0)
    await sendText('Beer 5')
    expect(buttonLabels(last(api, 'sendMessage'))).toContain('Food') // still in the flow
  })

  it('Create while a ➕ prompt is pending submits the finished splits and ends the flow', async () => {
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
  // review of PR #90: the user deleted the summary message. The split is
  // already parked, so the edit of the deleted message must not throw (it
  // used to: every later pick errored and Cancel/Create were unreachable).
  it('deleted summary: the next park re-posts the summary, Cancel stays reachable', async () => {
    const { bot, api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    await bot.api.deleteMessage(1111111, last(api, 'sendMessage').resultMessageId!) // the user deletes it

    await sendText('Wine 7')
    await click('Rent')
    const summary = last(api, 'sendMessage')
    expect(text(summary)).toContain('Beer')
    expect(text(summary)).toContain('Wine')
    expect(buttonLabels(summary)).toEqual(GROUP_KEYBOARD)
    await click(CANCEL)
    expect(text(last(api, 'editMessageText'))).toContain('nothing was stored')
    expect(stores).toHaveLength(0)
  })

  it('➕ on an older add-flow picker never discards the parked splits', async () => {
    const { bot, api, click, sendText, stores } = await setup()
    await sendText('12')
    const oldAddSplit = findButton(api.getOutgoingRequests(), ADD_SPLIT)!
    await sendText('13') // a second picker; the first one stays clickable
    await click(ADD_SPLIT) // opt in on the newer picker
    await sendText('Beer 5')
    await click('Food')

    await bot.handleUpdate(
      // ➕ on the OLDER picker
      generateCallbackQueryUpdate(oldAddSplit.data, { messageId: oldAddSplit.messageId }),
    )
    const prompt = last(api, 'editMessageText')
    expect(messageId(prompt)).toBe(oldAddSplit.messageId)
    expect(text(prompt)).toContain('split 2') // only a prompt
    expect(buttonLabels(prompt)).toEqual(GROUP_KEYBOARD)

    await click(CREATE)
    expect(stores).toHaveLength(1)
    expect((stores[0] as TransactionSplitStore[]).map((s) => [s.amount, s.description])).toEqual([
      ['5', 'Beer'],
    ])
  })

  it('double-tapping ➕ is not an error (identical edit → Telegram 400 "not modified")', async () => {
    const { bot, api, click, sendText } = await setup()
    // mirror Telegram: an edit that changes nothing is rejected
    const lastEdit = new Map<number, string>()
    bot.api.config.use(async (prev, method, payload) => {
      if (method === 'editMessageText') {
        const p = payload as { message_id: number }
        if (lastEdit.get(p.message_id) === JSON.stringify(payload))
          throw new MockApiError(400, 'Bad Request: message is not modified')
        lastEdit.set(p.message_id, JSON.stringify(payload))
      }
      return prev(method, payload)
    })
    await sendText('25')
    const optIn = findButton(api.getOutgoingRequests(), ADD_SPLIT)!
    for (let tap = 0; tap < 2; tap++)
      await bot.handleUpdate(
        generateCallbackQueryUpdate(optIn.data, { messageId: optIn.messageId }),
      ) // the SAME button twice: ➕ in the add picker
    await sendText('Beer 5')
    await click('Food')
    const sent = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage').length
    const onSummary = findButton(api.getOutgoingRequests(), ADD_SPLIT)!
    for (let tap = 0; tap < 2; tap++)
      await bot.handleUpdate(
        generateCallbackQueryUpdate(onSummary.data, { messageId: onSummary.messageId }),
      )
    expect(api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')).toHaveLength(sent) // no "An error occurred!" reply
    expect(text(last(api, 'editMessageText'))).toContain('split 2')
    await sendText('Snacks 3')
    expect(text(last(api, 'sendMessage'))).toContain('(split 2)')
  })

  it('double-tapping ✅ Create stores once and leaves the record untouched', async () => {
    const { bot, api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('Food')
    const create = findButton(api.getOutgoingRequests(), CREATE)!
    for (let tap = 0; tap < 2; tap++)
      await bot.handleUpdate(
        generateCallbackQueryUpdate(create.data, { messageId: create.messageId }),
      )
    expect(stores).toHaveLength(1)
    // the summary message (not the opt-in prompt) carries exactly one edit: the
    // record; the second tap did not overwrite it
    const edits = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText' && messageId(r) === create.messageId)
    expect(edits).toHaveLength(1)
    expect(text(edits[0]!)).toContain('Beer')
    const toast = api
      .getOutgoingRequests()
      .find((r) => r.method === 'answerCallbackQuery' && (r.payload as { text?: string }).text)
    expect(toast && (toast.payload as { text?: string }).text).toContain('already finished')
  })

  it('a picker older than the current draft is stale: it parks nothing', async () => {
    const { bot, api, click, sendText, stores } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    const pickerA = findButton(api.getOutgoingRequests(), 'Food')! // caption: 5 (Beer)
    await sendText('Chips 3') // the draft is replaced; picker B goes out
    const pickerB = findButton(api.getOutgoingRequests(), 'Food')!
    await bot.handleUpdate(
      generateCallbackQueryUpdate(pickerA.data, { messageId: pickerA.messageId }),
    )
    expect(text(last(api, 'editMessageText'))).toBe(ERROR_REPLY)
    expect(messageId(last(api, 'editMessageText'))).toBe(pickerA.messageId)
    expect(stores).toHaveLength(0)

    await bot.handleUpdate(
      // the picker for the current draft still parks it
      generateCallbackQueryUpdate(pickerB.data, { messageId: pickerB.messageId }),
    )
    expect(text(last(api, 'sendMessage'))).toContain('Chips')
    expect(text(last(api, 'sendMessage'))).not.toContain('Beer')
  })

  it('a sticker while the group is open is not read as an amount', async () => {
    const { bot, api, click, sendText } = await setup()
    await sendText('25')
    await click(ADD_SPLIT)
    const { text: _text, entities: _entities, ...message } = generateMessageUpdate('').message!
    await bot.handleUpdate({
      ...generateMessageUpdate(''),
      message: { ...message, sticker: { file_id: 'a', file_unique_id: 'b' } },
    } as unknown as Update)
    expect(api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')).toHaveLength(1) // the picker only: no retry hint
    await sendText('Beer 5') // still in split mode
    expect(text(last(api, 'sendMessage'))).toContain('(split 1)')
  })

  it('each split starts on page 1 of the categories', async () => {
    const categories = Array.from({ length: 21 }, (_, i) =>
      testCategory(String(i + 1), `Cat ${i + 1}`),
    )
    const { api, click, sendText } = await setup(categories)
    await sendText('25')
    await click(ADD_SPLIT)
    await sendText('Beer 5')
    await click('>>') // split 1 is parked from page 2 (the pager re-renders the keyboard only)
    expect(buttonLabels(last(api, 'editMessageReplyMarkup'))).toContain('Cat 21')
    await click('Cat 21')
    await sendText('Rent 800')
    const picker = last(api, 'sendMessage')
    expect(buttonLabels(picker)).toContain('Cat 1')
    expect(buttonLabels(picker)).not.toContain('<<')
  })

  // (a Create/Cancel/➕ click with no group left — a double-tap after the first
  // tap consumed the keyboard, or the 24h TTL — only toasts: splitOver)
})
