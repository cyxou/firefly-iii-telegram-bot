import { describe, expect, it } from 'vitest'
import { createFetchFreshness, createHealthHandler } from '#root/lib/health.js'
import { redis } from '#root/lib/redis.js'
import { createTestLogger } from '../helpers/bot.js'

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

describe.skipIf(!available)('health readiness against the real Redis (e2e)', () => {
  it('readyz is 200 while the runner is live, Redis answers and fetches are fresh', async () => {
    const freshness = createFetchFreshness()
    freshness.seed()
    const handler = createHealthHandler({
      port: 0,
      isRunning: () => true,
      ping: () => redis.ping(),
      freshness,
      staleAfterSec: 90,
      logger: createTestLogger(),
    })
    const response = await handler(new Request('http://127.0.0.1/readyz'))
    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 200,
      body: 'ok\n',
    })
  })
})
