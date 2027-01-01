import { describe, expect, it } from 'vitest'
import { redisTarget } from '#root/lib/redis.js'

// Safe to import: the ioredis client connects lazily and nothing here issues
// a command.

describe('redisTarget', () => {
  it('names scheme, host and port but never the userinfo', () => {
    const inputs = [
      'redis://:MARKER@host:6379',
      'redis://user:MARKER@host:6379',
      // A password containing '@' (percent-encoded) defeats regex stripping.
      'redis://:p%40ss-MARKER@host:6379',
    ]
    for (const input of inputs) {
      const target = redisTarget(input)
      expect(target, input).toBe('redis://host:6379')
      expect(target, input).not.toContain('MARKER')
    }
  })

  it('returns a URL without credentials unchanged', () => {
    expect(redisTarget('redis://valkey.example.svc:6379')).toBe('redis://valkey.example.svc:6379')
    expect(redisTarget('redis://host')).toBe('redis://host')
    expect(redisTarget('rediss://host:6380')).toBe('rediss://host:6380')
  })

  it('replaces a value that is not a URL with a fixed placeholder, without throwing', () => {
    const inputs = [
      'MARKER',
      '',
      // No scheme: URL() reads "localhost" as the scheme and leaves the host empty.
      'localhost:6379',
      'MARKER:secret',
    ]
    for (const input of inputs) {
      expect(() => redisTarget(input), input).not.toThrow()
      // A fixed literal: nothing of the input survives.
      expect(redisTarget(input), input).toBe('(unparseable REDIS_URL)')
    }
  })
})
