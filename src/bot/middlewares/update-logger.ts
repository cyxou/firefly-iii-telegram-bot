import type { Middleware, Transformer } from 'grammy'
// Ported from ~/code/rukevich/bot — debug-level tracing of every update,
// every Bot API call it makes, and elapsed time. ctx.api is a fresh per-update
// Api instance, so the transformer is naturally scoped to this update.
import type { Context } from '#root/bot/context.js'
import { performance } from 'node:perf_hooks'

// A credential-shaped run: 32 or more base64url characters. A Firefly token is
// a JWT — three dot-separated runs, each far longer — so all three are replaced
// and nothing of it survives. Commands, quick-add text, amounts and callback
// data contain no such run; a URL is masked only where a segment of it is
// itself such a run (a UUID, a long label). This middleware runs ahead of
// session(), so the flow a pasted token belongs to is not known here; shape is
// what works.
// ponytail: a value under 32 characters, or one containing characters outside
// A-Z a-z 0-9 _ -, is not masked; the token route itself rejects anything under
// 500 characters, so it is no gap today. A flow-aware mask is the upgrade path
// if a shorter credential ever needs hiding.
const CREDENTIAL_RUN = /[A-Za-z0-9_-]{32,}/g

/**
 * Structural copy of JSON-shaped data with credential-shaped strings masked.
 * Never throws: a back-reference becomes '[Circular]', as in pino's own output.
 */
function maskCredentials(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return value.replace(CREDENTIAL_RUN, '[redacted]')
  if (value === null || typeof value !== 'object') return value
  if (ancestors.has(value)) return '[Circular]'
  if (Array.isArray(value)) {
    ancestors.add(value)
    const copy = value.map((item) => maskCredentials(item, ancestors))
    ancestors.delete(value)
    return copy
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value // not a plain object: as is
  ancestors.add(value)
  const copy = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, maskCredentials(item, ancestors)]),
  )
  ancestors.delete(value)
  return copy
}

export function updateLogger(): Middleware<Context> {
  return async (ctx, next) => {
    const trace = ctx.logger.isLevelEnabled('debug')
    const transformer: Transformer = (previous, method, payload, signal) => {
      if (trace)
        ctx.logger.debug({ msg: 'Bot API call', method, payload: maskCredentials(payload) })
      return previous(method, payload, signal)
    }
    ctx.api.config.use(transformer)

    const { update_id, ...update } = ctx.update
    if (trace) ctx.logger.debug({ msg: 'Update received', update: maskCredentials(update) })

    const startTime = performance.now()
    try {
      await next()
    } finally {
      ctx.logger.debug({ msg: 'Update processed', elapsed: performance.now() - startTime })
    }
  }
}
