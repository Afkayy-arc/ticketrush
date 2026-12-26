import { catalogPrimary, catalogReplica, shardFor } from './db.ts';
import { cached } from './cache.ts';
import { config } from './config.ts';

type Row = { id: string; name: string; city: string; starts_at: Date; price_cents: number; poster_key: string | null };
export type EventView = { id: string; name: string; city: string; startsAt: string; priceCents: number; posterUrl: string | null };

const COLS = 'id, name, city, starts_at, price_cents, poster_key';
const view = (r: Row): EventView => ({
  id: r.id, name: r.name, city: r.city, startsAt: r.starts_at.toISOString(), priceCents: r.price_cents,
  posterUrl: r.poster_key && `${config.cdnPublic}/posters/${r.poster_key}`,
});

export function getEvent(id: string): Promise<EventView | null> {
  return cached('event', id, 30_000, async () => {
    const sql = `SELECT ${COLS} FROM events WHERE id = $1`;
    // The replica lags by a few ms, so a brand new event may only be on the primary.
    const row = (await catalogReplica.query<Row>(sql, [id])).rows[0]
      ?? (await catalogPrimary.query<Row>(sql, [id])).rows[0];
    return row ? view(row) : null;
  });
}

/** One second of staleness is fine for display. Buying always checks the shard. */
export function getAvailable(id: string): Promise<number | null> {
  return cached('available', id, 1000, async () => {
    const { rows } = await shardFor(id).query<{ available: number }>(
      'SELECT available FROM inventory WHERE event_id = $1', [id]);
    return rows[0]?.available ?? null;
  });
}

export async function listEvents(city: string | undefined, cursor: string | undefined, limit: number) {
  const [afterAt, afterId] = cursor ? decodeCursor(cursor) : [null, null];
  const { rows } = await catalogReplica.query<Row>({
    // Two statements, so each one matches an index exactly.
    text: city
      ? `SELECT ${COLS} FROM events WHERE city = $4 AND (starts_at, id) > (coalesce($1, now()), coalesce($2, '00000000-0000-0000-0000-000000000000'::uuid)) ORDER BY starts_at, id LIMIT $3`
      : `SELECT ${COLS} FROM events WHERE (starts_at, id) > (coalesce($1, now()), coalesce($2, '00000000-0000-0000-0000-000000000000'::uuid)) ORDER BY starts_at, id LIMIT $3`,
    values: city ? [afterAt, afterId, limit, city] : [afterAt, afterId, limit],
  });
  const last = rows.length === limit ? rows[rows.length - 1]! : null;
  return {
    events: rows.map(view),
    next: last && Buffer.from(`${last.starts_at.toISOString()}|${last.id}`).toString('base64url'),
  };
}

export class BadCursorError extends Error {}
export function decodeCursor(cursor: string): [string, string] {
  const [at = '', id = ''] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/.test(id)) throw new BadCursorError('bad cursor');
  return [at, id];
}
