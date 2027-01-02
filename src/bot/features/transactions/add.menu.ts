import type { Context } from '#root/bot/context.js'
import { Menu, MenuRange } from '@grammyjs/menu'
import { twoColumnRange } from '#root/bot/helpers/menu.js'
import { TransactionTypeProperty } from '#root/lib/firefly/service.js'
import { buildSplit } from './create.js'
import { showRecord, staleFlowExit } from './record.js'
import { showSplitSummary, startSplitGroup, txnSplitsMenu } from './split.menu.js'
import {
  newDepositMenu,
  newDepositTargetMenu,
  newTransferMenu,
  newTransferTargetMenu,
  txnForeignMenu,
} from './transfer.menu.js'

export const CATEGORIES_PER_PAGE = 20 // v1 CATEGORIES_PAGE_LIMIT

/**
 * Category-picker grid + `<<`/`>>` pager shared by the add and edit flows
 * (v1 addTransactionMenu / updateTransactionMenu pickers). Categories re-fetch
 * per render (render callbacks re-run on every click and must not write
 * session); the page counter lives in the flow state and only `onPage` mutates it.
 *
 * A failed fetch is deliberately not caught: the throw must reach the error
 * boundary (first render and click re-render alike) as a visible error — a
 * caught one rendered an empty grid, indistinguishable from "no categories".
 *
 * `onSkip` (optional, add flow only) adds a "Skip (no category)" button when the
 * instance has zero categories, so the amount-only flow is not a dead end
 * (issue #59). The edit flow passes nothing: its 🔙 already returns to the record.
 */
export async function appendCategoryPicker(
  ctx: Context,
  range: MenuRange<Context>,
  page: number | undefined,
  onPick: (ctx: Context) => unknown,
  onPage: (ctx: Context, page: number) => void,
  onSkip?: (ctx: Context) => unknown,
): Promise<void> {
  const categories = await ctx.firefly.listCategories()
  const current = page ?? 1
  const totalPages = Math.max(1, Math.ceil(categories.length / CATEGORIES_PER_PAGE))
  const slice = categories.slice((current - 1) * CATEGORIES_PER_PAGE, current * CATEGORIES_PER_PAGE)
  twoColumnRange(range, slice, (r, category) => {
    r.text(
      {
        text: () => category.attributes.name,
        payload: category.id,
      },
      onPick,
    )
  })
  if (categories.length === 0 && onSkip) {
    // non-empty payload by design: an empty one is the "stale keyboard" signal
    range.text({ text: (c) => c.i18n.t('labels.SKIP_CATEGORY'), payload: 'skip' }, onSkip)
  }
  if (current > 1) {
    range.text('<<', async (c) => {
      onPage(c, current - 1)
      c.menu.update() // menu@1.5: lazy void — no await needed
    })
  }
  if (current < totalPages) {
    range.text('>>', async (c) => {
      onPage(c, current + 1)
      c.menu.update()
    })
  }
  range.row()
}

// Category picker for the amount-only flow (v1 addTransactionMenu).
export const addTransactionMenu = new Menu<Context>('add-transaction')
  .dynamic(async (ctx) => {
    const range = new MenuRange<Context>()
    const flow = ctx.session.txnFlow
    if (!flow) return range // rendered outside a live flow (stale attach): empty grid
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
  .submenu(
    (c) => c.i18n.t('labels.TO_DEPOSITS'),
    'new-deposit',
    async (c) => {
      // markup-less edit injects new-deposit
      return c.editMessageText(
        c.i18n.t('transactions.add.selectRevenueAccount', {
          amount: c.session.txnFlow?.draft.amount ?? '',
        }),
        { parse_mode: 'Markdown' },
      )
    },
  )
  .row()
  .submenu(
    (c) => c.i18n.t('labels.TO_TRANSFERS'),
    'new-transfer',
    async (c) => {
      return c.editMessageText(
        c.i18n.t('transactions.add.selectSourceAccount', {
          amount: c.session.txnFlow?.draft.amount ?? '',
        }),
        { parse_mode: 'Markdown' },
      )
    },
  )
  .row()
  // issue #56: opt-in to a split group; single-split adds stay one click shorter.
  // A submenu (not a plain button): a Menu in reply_markup is rendered only by
  // a menu tree UPSTREAM of the running handler, so the nav injection is the way
  // txn-splits reaches this message (registered below, markup-less edit inside).
  .submenu((c) => c.i18n.t('labels.ADD_SPLIT'), 'txn-splits', startSplitGroup)
  .row()
  .text('🔙', (ctx) => ctx.deleteMessage())

// Shared with the split-group picker (split.menu.ts)
export async function onCategorySelected(ctx: Context) {
  const categoryId = String(ctx.match ?? '')
  // stale keyboard after the flow ended (finished elsewhere, or 24h TTL)
  if (!categoryId) return staleFlowExit(ctx)
  return storeWithdrawal(ctx, categoryId)
}

// Skip (no category), issue #59 — '' on the wire, like the quick flow
export const onCategorySkipped = (ctx: Context) => storeWithdrawal(ctx, null)

async function storeWithdrawal(ctx: Context, categoryId: string | null) {
  const flow = ctx.session.txnFlow
  if (!flow) return staleFlowExit(ctx)
  // split mode (issue #56): park the split, nothing is stored until Create.
  // Only the picker sent for the current draft may park it (split.menu.ts
  // handleSplitAmount) — checked BEFORE touching draft, which may already be
  // parked: a second click on a consumed picker, or one left over from an
  // earlier typed split, is stale.
  if (flow.splitGroup) {
    if (ctx.msg?.message_id !== flow.splitGroup.pickerMessageId) return staleFlowExit(ctx)
    flow.splitGroup.pickerMessageId = undefined
    flow.draft.categoryId = categoryId
    flow.splitGroup.splits.push({ ...flow.draft }) // a copy: later steps never mutate a parked split
    await ctx.deleteMessage() // the picker; the summary message is the anchor
    return showSplitSummary(ctx)
  }
  flow.draft.categoryId = categoryId
  const tr = await ctx.firefly.storeTransaction(
    buildSplit(flow.draft, TransactionTypeProperty.Withdrawal),
  )
  ctx.session.txnFlow = undefined
  return showRecord(ctx, tr, true)
}

addTransactionMenu.register([newDepositMenu, newTransferMenu, txnSplitsMenu]) // txn-splits: its Add-split submenu (issue #56)
newDepositMenu.register(newDepositTargetMenu)
newTransferMenu.register(newTransferTargetMenu)
newTransferTargetMenu.register(txnForeignMenu)
