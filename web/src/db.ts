// Same exports as ../../src/db.ts, backed by Postgres compiled to WebAssembly.
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { shardOf } from '../../src/shard.ts';
import schema from '../../db/orders.sql?raw';

type Result<T> = { rows: T[]; rowCount: number };
export type Client = { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Result<T>> };
export type Shard = Client & { lite: PGlite };

const client = (c: PGlite | Transaction): Client => ({
  async query<T>(sql: string, params?: unknown[]) {
    const r = await c.query<T>(sql, params);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  },
});

export const orderShards: Shard[] = [];
export const shardFor = (eventId: string): Shard => orderShards[shardOf(eventId, orderShards.length)]!;
export const tx = <T>(shard: Shard, fn: (c: Client) => Promise<T>): Promise<T> => shard.lite.transaction((t) => fn(client(t)));

export async function openShards(count: number): Promise<void> {
  const opened = await Promise.all(Array.from({ length: count }, async () => {
    const lite = await PGlite.create();
    await lite.exec(schema);
    return { ...client(lite), lite };
  }));
  orderShards.push(...opened);
}
