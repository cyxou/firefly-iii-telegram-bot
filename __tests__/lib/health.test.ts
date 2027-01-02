import type { RunnerHandle } from '@grammyjs/runner'
import type { ApiCallFn } from 'grammy'
import { run } from '@grammyjs/runner'
import { describe, expect, it, vi } from 'vitest'
import { createConfig } from '#root/config.js'
import {
  createFetchFreshness,
  createHealthHandler,
  readiness,
  startHealthServer,
  type ReadinessFlags,
} from '#root/lib/health.js'
import { createTestBot, createTestLogger, initializeBot, setupMockApi } from '../helpers/bot.js'

const T0 = 1_000_000
const fresh: ReadinessFlags = {
  running: true,
  redisOk: true,
  lastFetchAt: T0 - 1000,
  staleAfterMs: 90_000,
}

describe('readiness (pure)', () => {
  it('is ok when live, Redis ok and the last fetch is fresh', () => {
    expect(readiness(fresh, T0)).toBe('ok')
  })

  it('is runner-stopped before anything else is consulted', () => {
    expect(readiness({ ...fresh, running: false, redisOk: false }, T0)).toBe('runner-stopped')
  })

  it('is redis-unreachable when the ping failed', () => {
    expect(readiness({ ...fresh, redisOk: false }, T0)).toBe('redis-unreachable')
  })

  it('is fetch-stale beyond the threshold; fresh at the boundary', () => {
    expect(readiness({ ...fresh, lastFetchAt: T0 - 90_000 }, T0)).toBe('ok')
    expect(readiness(fresh, T0 + 90_001)).toBe('fetch-stale')
  })

  it('is fetch-stale when no fetch was ever recorded', () => {
    expect(readiness({ ...fresh, lastFetchAt: undefined }, T0)).toBe('fetch-stale')
  })
})

describe('createFetchFreshness', () => {
  it('records getUpdates successes on the injected clock, nothing else', async () => {
    let clock = 10
    const freshness = createFetchFreshness(() => clock)
    const prev = vi.fn(async () => ({ ok: true as const, result: [] as never[] }))
    const call = (method: 'getMe' | 'getUpdates', payload: object = {}) =>
      freshness.transformer(prev as unknown as ApiCallFn, method, payload as never)
    const payload = { offset: 0, limit: 1, timeout: 30 }

    await call('getMe')
    expect(freshness.lastFetchAt()).toBeUndefined()

    clock = 20
    expect(await call('getUpdates', payload)).toEqual({ ok: true, result: [] })
    expect(prev).toHaveBeenLastCalledWith('getUpdates', payload, undefined)
    expect(freshness.lastFetchAt()).toBe(20)

    prev.mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(call('getUpdates', payload)).rejects.toThrow('ECONNRESET')
    expect(freshness.lastFetchAt()).toBe(20)
  })

  it('seed sets the timestamp (quiet bot, first long poll)', () => {
    const freshness = createFetchFreshness(() => 7)
    expect(freshness.lastFetchAt()).toBeUndefined()
    freshness.seed()
    expect(freshness.lastFetchAt()).toBe(7)
  })

  it("the runner's getUpdates pass through the transformer (issue #73 assumption)", async () => {
    const { bot } = createTestBot()
    const freshness = createFetchFreshness()
    // Installed after the mock, so it is the outer transformer and sees the
    // runner's calls — the same position it has in src/main.ts relative to
    // grammY's own transformers.
    setupMockApi(bot)
    bot.api.config.use(freshness.transformer)
    await initializeBot(bot)
    expect(freshness.lastFetchAt()).toBeUndefined()

    // The runner polls in a microtask-tight loop on empty batches, which
    // starves timers: stop it from the outermost transformer, after the
    // freshness transformer has seen the call.
    let runner: RunnerHandle | undefined
    bot.api.config.use(async (prev, method, payload, signal) => {
      const response = await prev(method, payload, signal)
      if (method === 'getUpdates') void runner?.stop()
      return response
    })
    runner = run(bot)
    // Captured while the loop is live: stop() clears runner.task(), so reading
    // it afterwards resolves immediately and waits for nothing.
    const loop = runner.task()
    await loop
    expect(freshness.lastFetchAt()).toBeTypeOf('number')
    expect(runner.isRunning()).toBe(false)
  })
})

describe('health handler', () => {
  function setup(ping?: () => Promise<unknown>) {
    const flags = { running: true, redisOk: true, clock: T0 }
    const freshness = createFetchFreshness(() => flags.clock)
    freshness.seed()
    const handler = createHealthHandler({
      port: 0,
      isRunning: () => flags.running,
      ping:
        ping ??
        (async () => {
          if (!flags.redisOk) throw new Error('connection refused')
          return 'PONG'
        }),
      freshness,
      staleAfterSec: 90,
      logger: createTestLogger(),
      now: () => flags.clock,
    })
    return { flags, handler }
  }

  const probe = (handler: (r: Request) => Promise<Response>, path: string) =>
    handler(new Request(`http://127.0.0.1${path}`)).then(async (r) => ({
      status: r.status,
      body: await r.text(),
    }))

  it('healthz tracks only the runner flag', async () => {
    const { flags, handler } = setup()
    expect(await probe(handler, '/healthz')).toEqual({ status: 200, body: 'ok\n' })
    flags.running = false
    expect(await probe(handler, '/healthz')).toEqual({ status: 503, body: 'runner-stopped\n' })
  })

  it('readyz is 200 when live, Redis answers and fetches are fresh; 503 otherwise', async () => {
    const { flags, handler } = setup()
    expect(await probe(handler, '/readyz')).toEqual({ status: 200, body: 'ok\n' })

    flags.clock = T0 + 90_001
    expect(await probe(handler, '/readyz')).toEqual({ status: 503, body: 'fetch-stale\n' })

    flags.clock = T0
    flags.redisOk = false
    expect(await probe(handler, '/readyz')).toEqual({ status: 503, body: 'redis-unreachable\n' })

    flags.redisOk = true
    flags.running = false
    expect(await probe(handler, '/readyz')).toEqual({ status: 503, body: 'runner-stopped\n' })
  })

  it('readyz answers for a stopped runner without waiting on Redis', async () => {
    const ping = vi.fn(async () => new Promise(() => {}))
    const { flags, handler } = setup(ping)
    flags.running = false
    expect(await probe(handler, '/readyz')).toEqual({ status: 503, body: 'runner-stopped\n' })
    expect(ping).not.toHaveBeenCalled()
  })

  it('readyz gives up on a Redis that never answers', async () => {
    vi.useFakeTimers()
    try {
      const { handler } = setup(() => new Promise(() => {}))
      const pending = probe(handler, '/readyz')
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({ status: 503, body: 'redis-unreachable\n' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers 404 elsewhere', async () => {
    const { handler } = setup()
    expect((await probe(handler, '/')).status).toBe(404)
  })
})

// Bun.serve exists only under the Bun runtime (CI's gate); vitest's node
// workers on a dev machine exercise the same handler above.
describe.skipIf(typeof Bun === 'undefined')('health server (Bun.serve)', () => {
  it('serves the handler on an ephemeral port until stopped', async () => {
    let running = true
    const server = startHealthServer({
      port: 0,
      isRunning: () => running,
      ping: async () => 'PONG',
      freshness: createFetchFreshness(),
      staleAfterSec: 90,
      logger: createTestLogger(),
    })
    const url = `http://127.0.0.1:${server.port}/healthz`
    expect(await (await fetch(url)).text()).toBe('ok\n')
    running = false
    expect((await fetch(url)).status).toBe(503)
    await server.stop(true)
    await expect(fetch(url)).rejects.toThrow()
  })
})

describe('config: HEALTH_PORT / HEALTH_STALE_FETCH_SEC', () => {
  it('health server is disabled when HEALTH_PORT is unset; threshold defaults to 90', () => {
    const c = createConfig({ BOT_TOKEN: '123456:ABCdef' })
    expect(c.healthPort).toBeUndefined()
    expect(c.healthStaleFetchSec).toBe(90)
  })

  it('an empty value behaves as unset (a k8s env or .env line with no value)', () => {
    const c = createConfig({
      BOT_TOKEN: '123456:ABCdef',
      HEALTH_PORT: '',
      HEALTH_STALE_FETCH_SEC: '',
    })
    expect(c.healthPort).toBeUndefined()
    expect(c.healthStaleFetchSec).toBe(90)

    const blank = createConfig({
      BOT_TOKEN: '123456:ABCdef',
      HEALTH_PORT: '  ',
      HEALTH_STALE_FETCH_SEC: ' ',
    })
    expect(blank.healthPort).toBeUndefined()
    expect(blank.healthStaleFetchSec).toBe(90)
  })

  it('parses both, and rejects a bad port or threshold', () => {
    const c = createConfig({
      BOT_TOKEN: '123456:ABCdef',
      HEALTH_PORT: '8080',
      HEALTH_STALE_FETCH_SEC: '120',
    })
    expect(c.healthPort).toBe(8080)
    expect(c.healthStaleFetchSec).toBe(120)
    for (const port of ['0', '70000', 'abc', '1.5']) {
      expect(() => createConfig({ BOT_TOKEN: '123456:ABCdef', HEALTH_PORT: port }), port).toThrow()
    }
    expect(() =>
      createConfig({ BOT_TOKEN: '123456:ABCdef', HEALTH_STALE_FETCH_SEC: '0' }),
    ).toThrow()
  })
})
