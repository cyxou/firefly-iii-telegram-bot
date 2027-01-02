import type { Logger } from '#root/logger.js'
import type { Transformer } from 'grammy'

// Health endpoints for Kubernetes probes (issue #73). Liveness is the process
// and the runner alone; everything external (Redis, Telegram) is readiness
// only, so an upstream outage takes the pod out of service, not into a
// crash loop.

export type Readiness = 'ok' | 'runner-stopped' | 'redis-unreachable' | 'fetch-stale'

export interface ReadinessFlags {
  running: boolean
  /** the last Redis ping succeeded */
  redisOk: boolean
  /** epoch ms of the last successful getUpdates; undefined when none recorded */
  lastFetchAt: number | undefined
  staleAfterMs: number
}

/** Pure readiness evaluation; `now` is the clock (epoch ms). */
export function readiness(flags: ReadinessFlags, now: number): Readiness {
  if (!flags.running) return 'runner-stopped'
  if (!flags.redisOk) return 'redis-unreachable'
  if (flags.lastFetchAt === undefined || now - flags.lastFetchAt > flags.staleAfterMs)
    return 'fetch-stale'
  return 'ok'
}

export interface FetchFreshness {
  /** Install on bot.api.config before run(bot). */
  transformer: Transformer
  /** Call when the runner starts, so a quiet bot is not "unready" during its first long poll. */
  seed: () => void
  lastFetchAt: () => number | undefined
}

// The runner (2.0.3) exposes no error hook, so the "last successful getUpdates"
// signal is recorded here: every getUpdates the runner makes goes through
// bot.api, hence through its transformers.
export function createFetchFreshness(now: () => number = Date.now): FetchFreshness {
  let lastAt: number | undefined
  return {
    transformer: async (prev, method, payload, signal) => {
      const response = await prev(method, payload, signal)
      if (method === 'getUpdates') lastAt = now()
      return response
    },
    seed: () => {
      lastAt = now()
    },
    lastFetchAt: () => lastAt,
  }
}

export interface HealthServerDeps {
  port: number
  /** runner.isRunning() */
  isRunning: () => boolean
  /** the shared Redis client's ping() */
  ping: () => Promise<unknown>
  freshness: FetchFreshness
  staleAfterSec: number
  logger: Logger
  now?: () => number
}

// Bodies are the status word only — nothing about the Redis target
// (REDIS_URL may carry a password).
function reply(status: 200 | 503, body: string) {
  return new Response(`${body}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

// GET /healthz: 200 iff the runner is running — never Telegram reachability.
// The kubelet's default probe timeout: a slower ping already counts as a
// failure there, and waiting on the ioredis client would hold the request.
const PING_TIMEOUT_MS = 1000

// GET /readyz: 200 iff live AND Redis answers AND the last successful getUpdates
// is fresher than staleAfterSec.
export function createHealthHandler(deps: HealthServerDeps) {
  const now = deps.now ?? Date.now
  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (pathname === '/healthz') {
      return deps.isRunning() ? reply(200, 'ok') : reply(503, 'runner-stopped')
    }
    if (pathname === '/readyz') {
      if (!deps.isRunning()) return reply(503, 'runner-stopped')
      let redisOk = false
      try {
        await Promise.race([
          deps.ping(),
          new Promise<never>((_, reject) =>
            setTimeout(reject, PING_TIMEOUT_MS, new Error('Redis ping timed out')),
          ),
        ])
        redisOk = true
      } catch {
        // reported through the status word
      }
      const status = readiness(
        {
          running: deps.isRunning(),
          redisOk,
          lastFetchAt: deps.freshness.lastFetchAt(),
          staleAfterMs: deps.staleAfterSec * 1000,
        },
        now(),
      )
      return reply(status === 'ok' ? 200 : 503, status)
    }
    return new Response('Not Found', { status: 404 })
  }
}

export function startHealthServer(deps: HealthServerDeps) {
  const server = Bun.serve({ port: deps.port, fetch: createHealthHandler(deps) })
  deps.logger.info({ port: server.port }, 'Health endpoints listening')
  return server
}
