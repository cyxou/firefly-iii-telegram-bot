import type { LoggerOptions, TransportTargetOptions } from 'pino'
import process from 'node:process'
import { pino } from 'pino'

// Reads env directly (not config) so the logger never depends on the config
// singleton — logger must be importable by bare scripts without full env.

const level = process.env.LOG_LEVEL ?? 'info'

const targets: TransportTargetOptions[] = process.stdout.isTTY
  ? [
      {
        target: 'pino-pretty',
        level,
        options: { ignore: 'pid,hostname', translateTime: true },
      },
    ]
  : [
      {
        target: 'pino/file',
        level,
        options: { destination: 1 },
      },
    ] // stdout

if (process.env.LOG_FILE) {
  targets.push({
    target: 'pino/file',
    level,
    options: { destination: process.env.LOG_FILE, mkdir: true },
  })
}

// pino's default serializer copies every enumerable property of an error. An
// HTTP-client error (axios) carries the whole request: `config` with the
// user's `Authorization: Bearer <token>`, the raw `request` and the `response`
// (which embeds the config again). Every failure resErrorInterceptor has no
// mapping for — a 5xx, a timeout — therefore wrote the Firefly token to stdout
// and LOG_FILE. Keep only what identifies the failed call; every other error
// is serialized exactly as before.
function serializeError(err: unknown) {
  const serialized = pino.stdSerializers.err(err as Error)
  if (!isHttpError(err)) return serialized
  return {
    type: serialized.type,
    message: serialized.message,
    stack: serialized.stack,
    code: err.code,
    status: err.status ?? err.response?.status,
    method: err.config?.method,
    url: err.config?.url,
  }
}

// Detected by shape rather than by class: `config` is where the headers live,
// and `request` and `response` embed the request too.
interface HttpError {
  code?: string
  status?: number
  config?: { method?: string; url?: string }
  response?: { status?: number }
}

function isHttpError(err: unknown): err is HttpError {
  return (
    typeof err === 'object' &&
    err !== null &&
    ['config', 'request', 'response'].some((key) => key in err)
  )
}

// Exported for tests: a transport cannot be combined with a stream, so a test
// builds `pino(loggerOptions, stream)` to run the production serializers over a
// capturable sink.
export const loggerOptions: LoggerOptions = { serializers: { err: serializeError } }

export const logger = pino({
  ...loggerOptions,
  level,
  transport: { targets },
})

export type Logger = typeof logger
