import { describe, expect, it } from 'vitest'
import { createBot } from '#root/bot/index.js'
import { redis } from '#root/lib/redis.js'
import { createSessionStorage } from '#root/lib/session.js'
import { createMemorySettingsStore, defaultSettings } from '#root/lib/settings-store.js'
import {
  createTestConfig,
  createTestFireflyService,
  createTestLogger,
  findButton,
  generateCallbackQueryUpdate,
  generateMessageUpdate,
  initializeBot,
  setupMockApi,
  testAccount,
  testCategory,
} from '../helpers/bot.js'

// e2e/setup.ts may already have connected this shared instance — ioredis
// rejects a second connect() while connected, so only connect when needed.
const available = await (async () => {
  try {
    if (redis.status !== 'ready') await redis.connect()
    await redis.ping()
    return true
  } catch {
    return false
  }
})()

const CONFIGURED = defaultSettings({
  fireflyUrl: 'https://ff.example.com',
  fireflyApiUrl: 'https://ff.example.com/api',
  fireflyAccessToken: 'x'.repeat(500),
})

async function makeBot() {
  const config = createTestConfig()
  // ONE fake per bot: ctx.firefly is rebuilt per update from the factory, and
  // the fake's transactions array is Firefly-server state — it must survive
  // across updates (edit flows read back what an earlier update stored)
  const firefly = createTestFireflyService({
    accounts: [
      testAccount('1', 'Checking', { type: 'asset', currencyId: '1', currencySymbol: 'USD' }),
      testAccount('2', 'Cash wallet', {
        type: 'Cash account',
        currencyId: '1',
        currencySymbol: 'USD',
      }),
      testAccount('3', 'EUR wallet', { type: 'asset', currencyId: '2', currencySymbol: 'EUR' }),
      testAccount('4', 'Employer', { type: 'revenue' }),
    ],
    categories: [testCategory('1', 'Food')],
    transactions: [],
  })
  const bot = createBot(config.botToken, {
    config,
    logger: createTestLogger(),
    settingsStore: createMemorySettingsStore({ 1111111: CONFIGURED }),
    firefly: () => firefly,
    sessionStorage: createSessionStorage(),
  })
  const api = setupMockApi(bot)
  await initializeBot(bot)
  const click = async (label: string) => {
    const btn = findButton(api.getOutgoingRequests(), label)
    if (!btn) throw new Error(`button not found: ${label}`)
    await bot.handleUpdate(generateCallbackQueryUpdate(btn.data, { messageId: btn.messageId }))
  }
  const send = (text: string) => bot.handleUpdate(generateMessageUpdate(text))
  return { bot, api, click, send }
}

describe.skipIf(!available)('transactions (e2e, real redis)', () => {
  it('quick add: "Groceries 25" → withdrawal record; session survives (no flow leak)', async () => {
    const { api, send } = await makeBot()
    await send('Groceries 25')
    const reply = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'sendMessage')
      .at(-1)!
    expect((reply.payload as any).text).toContain('Groceries')
  })

  it('slow add round-trip through redis: amount → picker → category → record', async () => {
    const { api, click, send } = await makeBot()
    await send('12')
    await click('Food')
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect((edit.payload as any).text).toContain('Food')
  })

  // issue #56: the split-group state (splitGroup + split_amount step) lives in
  // the redis session across text and callback updates
  it('split group round-trip through redis: two typed splits → one record, no Edit button', async () => {
    const { api, click, send } = await makeBot()
    await send('12')
    await click('➕ Add split')
    await send('Beer 5')
    await click('Food')
    await click('➕ Add split')
    await send('Snacks 7')
    await click('Food')
    await click('✅ Create')
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect((edit.payload as any).text).toContain('Beer')
    expect((edit.payload as any).text).toContain('Snacks')
    expect((edit.payload as any).text).toContain('12.00')
    const kb = ((edit.payload as any).reply_markup.inline_keyboard ?? []) as unknown[]
    expect(kb.flat()).toHaveLength(0) // multi-split record: no Edit button (PR #84 guard)
  })

  // review fix: split mode always has a way out that stores nothing
  it('✖ Cancel round-trip through redis: nothing stored, text input freed', async () => {
    const { api, click, send } = await makeBot()
    await send('12')
    await click('➕ Add split')
    await click('✖ Cancel')
    const cancelled = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect((cancelled.payload as any).text).toContain('nothing was stored')
    await send('Beer 5') // a fresh quick transaction, not a split
    const reply = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'sendMessage')
      .at(-1)!
    expect((reply.payload as any).text).toContain('Beer')
  })

  it('two pickers for one split park it once (no duplicated split)', async () => {
    const { api, bot, click, send } = await makeBot()
    await send('12')
    await click('➕ Add split')
    await send('Beer 5')
    const pickerA = findButton(api.getOutgoingRequests(), 'Food')!
    await send('Chips 3') // second picker; the first one is still in the chat
    await click('Food')
    await bot.handleUpdate(
      generateCallbackQueryUpdate(pickerA.data, { messageId: pickerA.messageId }),
    )
    await click('✅ Create')
    const record = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    const text = (record.payload as any).text as string
    expect(text.match(/Chips/g)).toHaveLength(1)
    expect(text).not.toContain('Beer')
    expect(text).toContain('*3*') // one split of 3, not two of 3 (6)
  })

  it('transfer with foreign amount: full submenu walk + typed amount + prompt deletion', async () => {
    const { api, bot, click, send } = await makeBot()
    await send('100')
    await click('↔️ New transfer')
    await click('Checking')
    await click('EUR wallet')
    await bot.handleUpdate(generateMessageUpdate('90'))
    expect(api.getOutgoingRequests().some((r) => r.method === 'deleteMessage')).toBe(true)
    const reply = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'sendMessage')
      .at(-1)!
    expect((reply.payload as any).text).toContain('90')
  })

  it('list: tabs + day nav re-render through redis-backed menus', async () => {
    const { api, click, send } = await makeBot()
    await send('🔀 Transactions')
    const first = api.getOutgoingRequests().find((r) => r.method === 'sendRichMessage')
    expect(first).toBeDefined()
    await click('📥 Deposits')
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect((edit.payload as any).rich_message).toBeDefined()
  })

  it('edit round-trip through redis: category change re-renders the record', async () => {
    const { api, click, send } = await makeBot()
    await send('Groceries 25')
    await click('✏️ Edit')
    await click('🔖 Category')
    await click('Food')
    const edit = api
      .getOutgoingRequests()
      .filter((r) => r.method === 'editMessageText')
      .at(-1)!
    expect((edit.payload as any).text).toContain('Food')
  })

  it('edit amount through redis: typed text updates, prompt deleted, session clean', async () => {
    const { api, bot, click, send } = await makeBot()
    await send('Groceries 25')
    await click('✏️ Edit')
    await click('💸 Amount')
    await bot.handleUpdate(generateMessageUpdate('30'))
    expect(api.getOutgoingRequests().some((r) => r.method === 'deleteMessage')).toBe(true)
    // next text is a NEW add — editFlow did not leak across the redis session
    await send('Cinema 9')
    const replies = api.getOutgoingRequests().filter((r) => r.method === 'sendMessage')
    expect(replies.length).toBeGreaterThanOrEqual(3) // record + fresh record + new record
  })

  it('delete through redis: confirm → YES removes the message and transaction', async () => {
    const { api, click, send } = await makeBot()
    await send('Groceries 25')
    await click('✏️ Edit')
    await click('❌ Delete')
    await click('✅ Yes')
    expect(api.getOutgoingRequests().some((r) => r.method === 'deleteMessage')).toBe(true)
  })
})
