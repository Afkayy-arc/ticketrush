import pg from 'pg';
import { config } from './config.ts';
import { shardOf } from './shard.ts';

function pool(url: string): pg.Pool {
  const p = new pg.Pool({
    connectionString: url,
    max: config.poolSize,
    connectionTimeoutMillis: 3000, // fail fast when the pool is exhausted
    statement_timeout: 3000,
    idle_in_transaction_session_timeout: 10_000,
  });
  // An idle client losing its connection must not crash the process.
  p.on('error', (err) => console.error('pg pool error', err.message));
  return p;
}

export const catalogPrimary = pool(config.catalogPrimary);
export const catalogReplica = pool(config.catalogReplica);
export const orderShards = config.orderShards.map(pool);

export function shardFor(eventId: string): pg.Pool {
  return orderShards[shardOf(eventId, orderShards.length)]!;
}

export async function tx<T>(p: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await p.connect();
  let broken: Error | undefined;
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    c.release(broken);
  }
}

export async function closeDb(): Promise<void> {
  await Promise.all([catalogPrimary, catalogReplica, ...orderShards].map((p) => p.end()));
}
