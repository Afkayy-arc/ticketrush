import { Redis } from 'ioredis';
import { config } from './config.ts';
import { cacheRequests, rateLimited } from './metrics.ts';

// Redis is an optimisation here, never the source of truth: if it is slow or
// down, commands fail fast and callers carry on without it.
export const redis = new Redis(config.redis, {
  commandTimeout: 250,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
});
redis.on('error', (err) => console.error('redis error', err.message));

const inflight = new Map<string, Promise<unknown>>();

/**
 * Cache-aside with two stampede guards: concurrent misses in one process share
 * a single load, and TTLs are jittered so hot keys do not expire together.
 */
export async function cached<T>(name: string, key: string, ttlMs: number, load: () => Promise<T | null>): Promise<T | null> {
  const k = `${name}:${key}`;
  const hit = await redis.get(k).catch(() => null);
  if (hit !== null) {
    cacheRequests.inc({ cache: name, result: 'hit' });
    return JSON.parse(hit) as T;
  }
  const running = inflight.get(k) as Promise<T | null> | undefined;
  if (running) {
    cacheRequests.inc({ cache: name, result: 'coalesced' });
    return running;
  }
  cacheRequests.inc({ cache: name, result: 'miss' });
  const p = (async () => {
    const value = await load();
    if (value !== null) {
      const ttl = Math.round(ttlMs * (0.8 + Math.random() * 0.4));
      await redis.set(k, JSON.stringify(value), 'PX', ttl).catch(() => {});
    }
    return value;
  })().finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

export const invalidate = (name: string, key: string) => redis.del(`${name}:${key}`).catch(() => 0);

// Token bucket. Runs inside Redis so every API instance shares one count, and
// uses the Redis clock so instances with drifting clocks agree.
const BUCKET = `
local rate, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1e6
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = math.min(burst, (tonumber(b[1]) or burst) + math.max(0, now - (tonumber(b[2]) or now)) * rate)
local ok = tokens >= 1
if ok then tokens = tokens - 1 end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', string.format('%.6f', now))
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate * 1000) + 1000)
if ok then return 0 end
return math.ceil((1 - tokens) / rate * 1000)`;

/** Returns 0 when allowed, otherwise the milliseconds to wait. */
export async function takeToken(bucket: string, id: string, rate: number, burst: number): Promise<number> {
  try {
    const wait = Number(await redis.eval(BUCKET, 1, `rl:${bucket}:${id}`, rate, burst));
    if (wait > 0) rateLimited.inc({ bucket });
    return wait;
  } catch {
    return 0; // fail open: losing the limiter should not take the shop down
  }
}
