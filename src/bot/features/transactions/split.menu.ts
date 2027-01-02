import type { Context, TxnDraft } from '#root/bot/context.js'
import type { CategoryRead } from '#root/lib/firefly/service.js'
import { Menu, MenuRange } from '@grammyjs/menu'
import { parseAmountInput, parseTransactionMessage } from '#root/bot/helpers/amount.js'
import { escapeMarkdown } from '#root/bot/helpers/markdown.js'
import { TransactionTypeProperty } from '#root/lib/firefly/service.js'
import { appendCategoryPicker, onCategorySelected, onCategorySkipped } from './add.menu.js'
import { buildSplit } from './create.js'
import { showRecord, staleFlowExit } from './record.js'

/** The Telegram 400s that only mean "skip this call" (GrammyError and the test mock alike). */
const is400 = (err: unknown, description: string) =>
  (err as { error_code?: number }).error_code === 400 &&
  (err as { description?: string }).description?.includes(description)

// Multi-split creation (issue #56). Opt-in from the add-flow category picker.
// While a group is open the router sends EVERY text here, so a split is typed
// `description amount` (quick-add syntax) with or without pressing ➕ first —
// ➕ is only the prompt. Each split gets its own category pick; the summary
// message is edited in place; Create submits the whole group in ONE store call;
// ✖ Cancel leaves without storing anything. Withdrawals only: the
// deposit/transfer paths store at once (per-split accounts / foreign amounts
// are out of scope).

/** Prompt for the next split's `description amount`. The caller owns the keyboard. */
export function splitPromptText(ctx: Context): string {
  const group = ctx.session.txnFlow!.splitGroup!
  return ctx.i18n.t('transactions.add.splitPrompt', { n: group.splits.length + 1 })
}

/**
 * Category picker for a split of the group: categories + 🔙 only (the 🔙 drops
 * the picker; the summary message above stays clickable).
 */
export const splitCategoryMenu = new Menu<Context>('txn-split-category')
  .dynamic(async (ctx) => {
    const range = new MenuRange<Context>()
    const flow = ctx.session.txnFlow
    if (!flow) return range
    await appendCategoryPicker(
      ctx,
      range,
      flow.categoryPage,
      onCategorySelected,
      (c, page) => {
        c.session.txnFlow!.categoryPage = page
      },
      onCategorySkipped,
    )
    return range
  })
  .text('🔙', (ctx) => ctx.deleteMessage())

// Static labels: menu@1.5 re-renders at click time and the hash always matches.
export const txnSplitsMenu = new Menu<Context>('txn-splits')
  .text(
    (c) => c.i18n.t('labels.ADD_SPLIT'),
    async (ctx) => {
      if (!ctx.session.txnFlow?.splitGroup) return splitOver(ctx)
      return showSplitPrompt(ctx)
    },
  )
  .text(
    (c) => c.i18n.t('labels.CREATE_TRANSACTION'),
    async (ctx) => {
      const flow = ctx.session.txnFlow
      if (!flow?.splitGroup) return splitOver(ctx)
      // a summary left over from an earlier flow can be clicked while this one has no split yet
      if (!flow.splitGroup.splits.length) {
        await ctx.answerCallbackQuery({ text: ctx.i18n.t('transactions.add.splitNoneYet') })
        return
      }
      const tr = await ctx.firefly.storeTransaction(
        flow.splitGroup.splits.map((d) => buildSplit(d, TransactionTypeProperty.Withdrawal)),
      )
      ctx.session.txnFlow = undefined
      return showRecord(ctx, tr, true) // the summary message becomes the record
    },
  )
  // the way out: nothing is stored, the flow is dropped and text input is free again
  .text((c) => c.i18n.t('labels.CANCEL'), cancelSplitGroup)

async function cancelSplitGroup(ctx: Context) {
  if (!ctx.session.txnFlow?.splitGroup) return splitOver(ctx)
  ctx.session.txnFlow = undefined
  return ctx.editMessageText(ctx.i18n.t('transactions.add.splitCancelled'), {
    reply_markup: { inline_keyboard: [] },
  })
}

/**
 * A keyboard of a group that is gone: Create/Cancel already consumed it (a
 * double-tap lands here) or the 24h TTL dropped the group. Toast only — an
 * edit would overwrite the record the first tap just rendered.
 */
function splitOver(ctx: Context) {
  return ctx.answerCallbackQuery({ text: ctx.i18n.t('transactions.add.splitOver') })
}

/** Prompt for the next split. Markup-less on purpose: the menu lib injects txn-splits (Cancel stays reachable). */
async function showSplitPrompt(ctx: Context) {
  try {
    await ctx.editMessageText(splitPromptText(ctx), { parse_mode: 'Markdown' })
  } catch (err) {
    // a double-tap re-sends the identical prompt: not an error, nothing to do
    if (!is400(err, 'message is not modified')) throw err
  }
}

/** Opt-in from the add-flow picker; ➕ on an older picker only re-shows the prompt. */
export async function startSplitGroup(ctx: Context) {
  const flow = ctx.session.txnFlow
  if (!flow) return staleFlowExit(ctx)
  // never reset: an older add-flow picker must not discard the parked splits
  if (!flow.splitGroup) flow.splitGroup = { total: flow.draft.amount, splits: [] }
  return showSplitPrompt(ctx)
}

/** Any text typed while the group is open: `description amount`, like a quick add. */
export async function handleSplitAmount(ctx: Context) {
  const flow = ctx.session.txnFlow!
  const parsed = parseTransactionMessage(ctx.msg?.text ?? '')
  const amount = parsed && parseAmountInput(parsed.amount)
  if (!amount) return ctx.reply(ctx.i18n.t('transactions.edit.badAmountTyped')) // stay in flow, retry
  const prev = flow.draft // type, date and source account are the group's, taken from the flow's draft
  flow.draft = {
    amount: String(amount),
    date: prev.date,
    description: parsed!.description ?? 'N/A',
    sourceAccount: prev.sourceAccount,
    destAccount: null, // slow-mode parity: Firefly infers the destination
    categoryId: null,
  }
  flow.categoryPage = 1 // every split starts on page 1
  const picker = await ctx.reply(
    ctx.i18n.t('transactions.add.splitPickCategory', {
      amount: String(amount),
      n: flow.splitGroup!.splits.length + 1,
    }),
    { parse_mode: 'Markdown', reply_markup: splitCategoryMenu },
  )
  // only this message may park the split; older pickers are stale (add.menu.ts)
  flow.splitGroup!.pickerMessageId = picker.message_id
}

/** Summary of the finished splits — a new message once, then edited in place. */
export async function showSplitSummary(ctx: Context) {
  const group = ctx.session.txnFlow!.splitGroup!
  // category names for the display (fetch-per-render is accepted, see picker)
  const categories = await ctx.firefly.listCategories()
  const text = ctx.i18n.t('transactions.add.splitSummary', {
    count: group.splits.length,
    sum: group.splits.reduce((sum, d) => sum + Number.parseFloat(d.amount), 0).toFixed(2),
    total: group.total,
    splits: group.splits.map((d, i) => splitLine(i + 1, d, categories)).join('\n'),
  })
  const opts = { parse_mode: 'Markdown' as const, reply_markup: txnSplitsMenu }
  const target = group.summaryMessage
  if (target) {
    try {
      return await ctx.api.editMessageText(target.chatId, target.messageId, text, opts)
    } catch (err) {
      // the user deleted the summary: post it again — the split is already
      // parked, and this message is the only one carrying Cancel/Create
      if (!is400(err, 'message to edit not found')) throw err
    }
  }
  const msg = await ctx.reply(text, opts)
  group.summaryMessage = { chatId: msg.chat.id, messageId: msg.message_id }
}

function splitLine(n: number, d: TxnDraft, categories: CategoryRead[]) {
  const description =
    d.description && d.description !== 'N/A' ? ` ${escapeMarkdown(d.description)}` : ''
  const category = categories.find((c) => c.id === d.categoryId)?.attributes.name
  return `${n}. *${Number.parseFloat(d.amount)}*${description}${category ? ` → ${escapeMarkdown(category)}` : ''}`
}
