import { randomUUID } from 'node:crypto';
import { orderShards, shardFor, tx } from './db.ts';
import { PAY } from './queue.ts';

export type Order = { id: string; eventId: string; quantity: number; amountCents: number; status: string; createdAt: Date };
export type PayJob = { orderId: string; eventId: string; userId: string; amountCents: number };
export type PlaceResult =
  | { kind: 'created' | 'replayed'; order: Order }
  | { kind: 'sold_out' | 'not_found' | 'key_reused' };

const COLS = `id, event_id AS "eventId", quantity, amount_cents AS "amountCents", status, created_at AS "createdAt"`;

class Abort extends Error {
  result: PlaceResult;
  constructor(result: PlaceResult) { super(result.kind); this.result = result; }
}

/**
 * Hold seats and record the order in one transaction on one shard.
 * The unique key makes a repeated request return the first order. The inventory
 * row is the hot lock during a sale, so it is updated last and held only for the commit.
 */
export async function placeOrder(eventId: string, userId: string, quantity: number, key: string): Promise<PlaceResult> {
  try {
    return await tx(shardFor(eventId), async (c) => {
      const created = await c.query<Order>(
        `INSERT INTO orders (id, event_id, user_id, quantity, amount_cents, idempotency_key)
         SELECT $1, event_id, $3, $4::int, price_cents * $4::int, $5 FROM inventory WHERE event_id = $2
         ON CONFLICT (user_id, event_id, idempotency_key) DO NOTHING RETURNING ${COLS}`,
        [randomUUID(), eventId, userId, quantity, key]);
      const order = created.rows[0];
      if (!order) {
        const prior = (await c.query<Order>(
          `SELECT ${COLS} FROM orders WHERE user_id = $1 AND event_id = $2 AND idempotency_key = $3`,
          [userId, eventId, key])).rows[0];
        if (!prior) return { kind: 'not_found' };
        return prior.quantity === quantity ? { kind: 'replayed', order: prior } : { kind: 'key_reused' };
      }
      const job: PayJob = { orderId: order.id, eventId, userId, amountCents: order.amountCents };
      await c.query('INSERT INTO outbox (queue, payload) VALUES ($1, $2)', [PAY, job]);
      const taken = await c.query(
        'UPDATE inventory SET available = available - $2 WHERE event_id = $1 AND available >= $2', [eventId, quantity]);
      if (!taken.rowCount) throw new Abort({ kind: 'sold_out' }); // roll the order back
      return { kind: 'created', order };
    });
  } catch (err) {
    if (err instanceof Abort) return err.result;
    throw err;
  }
}

/** Finish an order once. Redelivered messages find it settled and change nothing. */
export async function settleOrder(eventId: string, orderId: string, paid: boolean): Promise<boolean> {
  return tx(shardFor(eventId), async (c) => {
    const done = await c.query<{ quantity: number }>(
      `UPDATE orders SET status = $2 WHERE id = $1 AND status IN ('pending', 'review') RETURNING quantity`,
      [orderId, paid ? 'paid' : 'failed']);
    if (!done.rows[0]) return false;
    if (!paid) {
      await c.query('UPDATE inventory SET available = available + $2 WHERE event_id = $1', [eventId, done.rows[0].quantity]);
    }
    return true;
  });
}

/** The provider may or may not have charged. Keep the seats and flag it for a human. */
export async function markReview(eventId: string, orderId: string): Promise<void> {
  await shardFor(eventId).query(`UPDATE orders SET status = 'review' WHERE id = $1 AND status = 'pending'`, [orderId]);
}

export async function getOrder(eventId: string, orderId: string, userId: string): Promise<Order | null> {
  const { rows } = await shardFor(eventId).query<Order>(
    `SELECT ${COLS} FROM orders WHERE id = $1 AND event_id = $2 AND user_id = $3`, [orderId, eventId, userId]);
  return rows[0] ?? null;
}

/** The price of sharding by event: one user's orders are spread over all shards. */
export async function ordersOf(userId: string, limit: number): Promise<Order[]> {
  const parts = await Promise.all(orderShards.map((p) =>
    p.query<Order>(`SELECT ${COLS} FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`, [userId, limit])));
  return parts.flatMap((r) => r.rows).sort((a, b) => +b.createdAt - +a.createdAt).slice(0, limit);
}
