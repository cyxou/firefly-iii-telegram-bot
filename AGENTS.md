# Agent Instructions

## Build & Development Commands

```bash
bun install                # Install dependencies
bun run dev                # Dev with watch-reload
bun run start              # Run the bot (polling)
bunx tsc --noEmit          # Typecheck
bun run lint / bun run fix # oxlint (lint) / oxfmt (format) — no eslint in the toolchain
LOG_FILE=logs/bot.log LOG_LEVEL=debug bun run start  # Debug run with file logging (logs/ gitignored)
bunx vitest run            # Unit + integration tests (no external services needed)
docker compose -f compose.tests.yaml up -d   # ephemeral Redis for e2e
bun run test:e2e           # e2e (real Redis, Telegram still mocked)
bun run codegen            # Regenerate Firefly client into src/lib/firefly/generated
docker compose -f compose.firefly.yaml up -d        # DEV Firefly III + Postgres + Redis (optional dump auto-restore: seed/README.md)
```

### Worktree dev stacks

`compose.firefly.yaml` is worktree-safe: volumes/networks are isolated by the
compose project name (directory basename), host ports come from `FF_PORT` /
`REDIS_PORT` (defaults 8888/6379) read from `.env` via compose interpolation.
In a new worktree: `cp <main-repo>/.env .env`, then set `FF_PORT`/`REDIS_PORT`
to free ports (check `ss -ltn`; avoid 6380 — compose.tests.yaml publishes it),
point `FIREFLY_URL` at `http://localhost:<FF_PORT>` (delete or update
`FIREFLY_API_URL` if the copied .env sets it — it takes precedence), and set
`REDIS_URL=redis://localhost:<REDIS_PORT>` (the bot reads only `REDIS_URL`,
never `REDIS_PORT`). APP_KEY is committed, so stacks share it; optionally
drop a dump into `seed/` (see seed/README.md) to start populated.

This stack replaced an older MariaDB one (which used a different APP_KEY): a
dev DB created before the switch is orphaned in
`firefly-iii-telegram-bot_firefly_iii_db` — `docker volume rm` it if unwanted.
Compose normalizes the project name (lowercased, characters it rejects are
stripped), so worktree basenames differing only in case or punctuation map to
the same stack; `docker compose ls` lists live projects.

Dependency refreshes: use the `/update-deps` skill (`.claude/skills/update-deps/`)
— it encodes the pin exceptions, overrides mechanics, and CI-gate landmines.

## Architecture

Telegram bot (grammY, Bun, pure ESM, `#root/*` → `src/*`) for the Firefly III API.
Entry `src/main.ts` (polling only). `createBot(token, deps)` in `src/bot/index.ts`
is the DI seam: deps = `{ config, logger, settingsStore, firefly, sessionStorage }`.
Tests inject fakes here — never module-mock.

Middleware order (load-bearing): deps → errorBoundary → accessControl →
sequentialize → session(Redis) → i18n → setLocaleFromSettings →
features → unhandled (last).

- **Features** live in `src/bot/features/<name>/` (composer index.ts + \*.menu.ts + \*.router.ts).
- **Session** (`src/bot/context.ts`): one optional field per flow (e.g. `settingsFlow`).
  NEVER a shared `step` string (lint-tested). Flow state may expire (24h Redis TTL).
- **Credentials** live in `src/lib/settings-store.ts` (data/settings.json), never in session.
  Env (`FIREFLY_URL`/`FIREFLY_ACCESS_TOKEN`) seeds users with no stored settings
  (`bot/index.ts` `envDefaults`) — stored settings always win.
- **Firefly access** only through `FireflyService` (`src/lib/firefly/service.ts`).
  `src/lib/firefly/generated/` is codegen output — never hand-edit (except
  `model/currency-update.ts`, hand-preserved across regens).
- **i18n**: `@grammyjs/i18n` 0.5.1 with YAML `/locales` (en/es/it/ru). Do NOT
  upgrade to 1.x — it is Fluent-only. Locale keys are v1's, unchanged.
- **Menus**: `@grammyjs/menu` only. No raw InlineKeyboard, no `bot.callbackQuery`,
  no manual callback-data parsing (lint-tested). Payload buttons: read `ctx.match`.
- **Rich messages**: list content goes out as GFM markdown via
  `ctx.replyWithRichMessage` / `ctx.editMessageText({ markdown })` (grammy 1.46,
  Bot API 10.1) with menus attached as `reply_markup`. Escape user values
  (`bot/helpers/rich.ts`); column headers come from shared `tables.*` locale keys.
  Patterns: `docs/GRAMMY_MENUS.md`.
- **Report widget** (Bot API 10.4, Nov 2026): `/widget` sends the reports
  dashboard as an HTML widget, on grammY's native 10.4 support (≥1.48). Send,
  answer and edit go through the context aliases (`ctx.replyWithWidget`,
  `ctx.answerWidgetQuery`, `ctx.editMessageWidgetData`) — no `api.raw` casts.
  `ctx.from`/`ctx.chat` derive from the query, so access control and settings
  apply to the tapper like any other update. Queries are stateless
  `v:<view>@<YYYY-MM>` payloads (menu-payload discipline). The HTML is a size
  contract — zlib-9 ≤4096 B, state ≤1024 B — guarded by
  `__tests__/features/reports/report-widget-html.test.ts`; keep the template
  state-driven (locale/URL baked at send, data only in state). Production
  still refuses widgets per bot (`INPUT_MEDIA_WIDGET_NOT_ALLOWED`); QA them on
  the test server (`TELEGRAM_ENV=test`, token from its @BotFather).

## Testing Patterns

Drive a real bot: `createTestBot()` → `setupMockApi(bot)` → `initializeBot(bot)` →
`bot.handleUpdate(generateMessageUpdate(...))`, assert on recorded API calls.
Click buttons by visible label with `findButton()` and replay its callback_data.
Fake Firefly at the service boundary (`createTestFireflyService`). Architecture
rules live in `__tests__/lint/` — extend them, never bypass.

## Code Style

- pino via `ctx.logger` (per-update child). No console.log, no debug.
- Handlers return the reply promise.
- Non-null assertions allowed (`ctx.msg!.text`).
- Lint/format: **oxlint** (`.oxlintrc.json`) + **oxfmt** (`.oxfmtrc.json`,
  prettier-style: no semi, single quotes). No eslint — typescript-eslint caps at
  TS <6.1 and this repo runs TS 7. oxlint warnings on test helpers
  (no-unsafe-optional-chaining) are accepted; don't churn test code for them.

## Beads Issue Tracker

(unchanged — see `bd prime`)
