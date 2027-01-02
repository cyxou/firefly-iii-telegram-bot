import type { I18nContextFlavor } from '@grammyjs/i18n'
import type { MenuFlavor } from '@grammyjs/menu'
import type { Context as DefaultContext, SessionFlavor } from 'grammy'
import type { Config } from '#root/config.js'
import type { FireflyService } from '#root/lib/firefly/service.js'
import type { UserSettings } from '#root/lib/settings-store.js'
import type { Logger } from '#root/logger.js'

export type SettingsFlowStep = 'url' | 'api_url' | 'token'

export interface TxnAccount {
  id: string
  name: string
  type: string
  currencyId?: string
  currencySymbol?: string
}
export interface TxnDraft {
  amount: string
  date: string // ISO — captured from the text message that started the flow
  description: string
  sourceAccount?: TxnAccount | null
  destAccount?: TxnAccount | null
  categoryId?: string | null
  foreignAmount?: string
}
/** A split group being built (issue #56): `draft` is the split in progress, these are the finished ones. */
export interface SplitGroup {
  /** the amount that opened the flow — display hint only, never enforced */
  total: string
  splits: TxnDraft[]
  /** the summary message, edited in place (plain ids, never a closure) */
  summaryMessage?: { chatId: number; messageId: number }
  /**
   * Message id of the category picker for `draft`. Set when the picker goes
   * out, cleared when the split is parked. Only that message may park the
   * draft: an older picker would park the same split again (by reference,
   * doubling the amount) or — once another text replaced `draft` — park a
   * split under an amount its caption never showed.
   */
  pickerMessageId?: number
}
export interface TxnFlowState {
  step?: 'foreign_amount'
  draft: TxnDraft
  categoryPage?: number
  /** foreign-amount prompt to delete once the text lands (plain ids, never a closure) */
  promptMessage?: { chatId: number; messageId: number }
  /**
   * Defined = a split group is under construction. Every text message is then a
   * split (router keys on this, not on a step), so no typed text can become a
   * separate transaction or discard the group; ✖ Cancel is the way out.
   */
  splitGroup?: SplitGroup
}

export interface EditFlowState {
  transactionId: string
  /** text-input routes; also the editRouter key (own field, never a shared step) */
  step?: 'amount' | 'description'
  /** client-side page for the edit category picker (add-flow precedent) */
  categoryPage?: number
  /** text prompt to delete once the input lands (plain ids, never a closure) */
  promptMessage?: { chatId: number; messageId: number }
}

// One optional field per concurrent flow. NEVER add a shared `step` field
// (lint-tested in __tests__/lint/architecture.test.ts).
export interface SessionData {
  settingsFlow?: { step: SettingsFlowStep }
  categoryFlow?: { step: 'add' | 'rename'; names?: string[]; categoryId?: string }
  txnFlow?: TxnFlowState
  /** record message Edit-button payload source — v1 currentTransaction.id reduced to an id */
  recordTrId?: string
  editFlow?: EditFlowState
  // Per-list view state (active tab, anchored date)
  lists?: Record<string, { view?: string; date?: string }>
}

interface ExtendedContextFlavor {
  config: Config
  logger: Logger
  settings: UserSettings | undefined
  firefly: FireflyService
  saveSettings: (settings: UserSettings) => Promise<void>
}

export type Context = DefaultContext &
  ExtendedContextFlavor &
  SessionFlavor<SessionData> &
  MenuFlavor &
  I18nContextFlavor
