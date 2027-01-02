import process from 'node:process'
import { run } from '@grammyjs/runner'
import { createBot } from '#root/bot/index.js'
import { config } from '#root/config.js'
import { createFireflyService } from '#root/lib/firefly/service.js'
import { createFetchFreshness, startHealthServer } from '#root/lib/health.js'
import { REDIS_URL, redis, redisTarget } from '#root/lib/redis.js'
import { createSessionStorage } from '#root/lib/session.js'
import { createFileSettingsStore } from '#root/lib/settings-store.js'
import { logger } from '#root/logger.js'
import { BOT_VERSION } from '#root/version.js'

const SHUTDOWN_TIMEOUT_MS = 5000

async function main() {
  // Fail fast: a misconfigured REDIS_URL must crash at boot (loud), not fail
  // on every update after a deceptively healthy start. The 'error' listener
  // captures the real connection failure (ECONNREFUSED & friends) and keeps
  // ioredis from printing "[ioredis] Unhandled error event" console noise.
  let lastConnectionError: Error | undefined
  redis.on('error', (error) => {
    lastConnectionError = error
    logger.debug(error, 'Redis connection error')
  })
  try {
    await redis.ping()
  } catch (error) {
    // The ping rejects with an opaque MaxRetriesPerRequestError; the cause
    // above is what an operator actually needs to see.
    const cause = lastConnectionError?.message ?? (error as Error).message
    throw new Error(
      `Redis is unreachable at ${redisTarget(REDIS_URL)} — ${cause}. Is Redis running?`,
      {
        cause: error,
      },
    )
  }

  const bot = createBot(config.botToken, {
    config,
    logger,
    settingsStore: createFileSettingsStore('data/settings.json'),
    firefly: createFireflyService,
    sessionStorage: createSessionStorage(),
  })

  // Readiness signal (issue #73): every getUpdates the runner makes passes
  // through bot.api, so successes are recorded in a transformer.
  const freshness = createFetchFreshness()
  bot.api.config.use(freshness.transformer)

  await Promise.all([bot.init(), bot.api.deleteWebhook()])
  // Seeded so a quiet bot is not "unready" during its first long poll.
  freshness.seed()
  const runner = run(bot)

  // Started only once the runner is live: earlier, /healthz would answer 503
  // through the Telegram round-trips above and a liveness probe could restart
  // the pod mid-boot.
  const healthServer = config.healthPort
    ? startHealthServer({
        port: config.healthPort,
        isRunning: () => runner.isRunning(),
        ping: () => redis.ping(),
        freshness,
        staleAfterSec: config.healthStaleFetchSec,
        logger,
      })
    : undefined
  onShutdown(async () => {
    logger.info('Shutdown')
    await runner.stop()
    await healthServer?.stop(true)
  })
  logger.info({ msg: 'Bot running', username: bot.botInfo.username, version: BOT_VERSION })
}

main().catch((error) => {
  logger.error(error)
  process.exit(1)
})

function onShutdown(cleanUp: () => Promise<void>) {
  let isShuttingDown = false
  const handleShutdown = () => {
    if (isShuttingDown) return
    isShuttingDown = true
    setTimeout(() => {
      logger.warn('Graceful shutdown timed out, forcing exit')
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS)
    void cleanUp()
      .then(() => process.exit(0))
      .catch((error) => {
        logger.error(error)
        process.exit(1)
      })
  }
  process.on('SIGINT', handleShutdown)
  process.on('SIGTERM', handleShutdown)
}
