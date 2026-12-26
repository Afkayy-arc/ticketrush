// The system around the database, simulated in one tab: load balancer, servers,
// queue, workers and a payment provider. Ordering, sharding, retries and the
// circuit breaker are the server's own modules.
import { markReview, placeOrder, settleOrder, type Order, type PayJob } from '../../src/orders.ts';
import { CircuitBreaker, CircuitOpenError, retry, type BreakerState } from '../../src/resilience.ts';
import { shardOf } from '../../src/shard.ts';
import { openShards, orderShards, shardFor, tx } from './db.ts';

export const SHARDS = 2;
export type Show = { id: string; name: string; place: string; when: string; priceCents: number; seats: number };
export const shows: Show[] = [
  { id: '8f6f0c1e-2f0b-4d0a-9c57-1b1e6a7d0001', name: 'Night Signal', place: 'Harbour Hall, Karachi', when: 'Fri 12 March, 20:00', priceCents: 450_000, seats: 300 },
  { id: '8f6f0c1e-2f0b-4d0a-9c57-1b1e6a7d0002', name: 'The Paper Orchestra', place: 'Old Fort Stage, Lahore', when: 'Sat 20 March, 19:30', priceCents: 600_000, seats: 300 },
  { id: '8f6f0c1e-2f0b-4d0a-9c57-1b1e6a7d0003', name: 'Salt & Static', place: 'Margalla Arena, Islamabad', when: 'Thu 1 April, 21:00', priceCents: 300_000, seats: 300 },
];
export const shardName = (id: string) => `Database ${shardOf(id, SHARDS) + 1}`;

export type Server = { name: string; up: boolean; handled: number; active: number };
export const state = {
  servers: ['Server 1', 'Server 2', 'Server 3'].map((name): Server => ({ name, up: true, handled: 0, active: 0 })),
  paymentsUp: true,
  circuit: 'closed' as BreakerState,
  waiting: 0, // payments queued, delayed or being charged
  paymentCalls: 0,
  charges: new Map<string, number>(),
  retried: 0,
  soldOut: 0,
};

let changed = () => {};
let log = (_: string) => {};
export const onChange = (fn: () => void) => { changed = fn; };
export const onLog = (fn: (line: string) => void) => { log = fn; };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function start() {
  await openShards(SHARDS);
  for (const s of shows) {
    await shardFor(s.id).query(
      'INSERT INTO inventory (event_id, price_cents, total, available) VALUES ($1, $2, $3, $3)', [s.id, s.priceCents, s.seats]);
  }
  orderShards.forEach((_, i) => void relay(i));
}

// --- Buying -----------------------------------------------------------------

export type BuyResult = { kind: 'created' | 'replayed'; order: Order } | { kind: 'sold_out' | 'busy' | 'down' | 'failed' };

// One token bucket per user: 5 at once, then one per second.
const buckets = new Map<string, { tokens: number; at: number }>();
function allowed(user: string): boolean {
  const now = performance.now() / 1000;
  const b = buckets.get(user) ?? { tokens: 5, at: now };
  const tokens = Math.min(5, b.tokens + (now - b.at));
  buckets.set(user, { tokens: tokens >= 1 ? tokens - 1 : tokens, at: now });
  return tokens >= 1;
}

/** One buy request through the load balancer. A server that dies mid-request costs a retry with the same key. */
export async function buy(showId: string, user: string, quantity: number, key: string): Promise<BuyResult> {
  if (!allowed(user)) return { kind: 'busy' };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const up = state.servers.filter((s) => s.up);
    if (!up.length) return { kind: 'down' };
    const least = Math.min(...up.map((s) => s.active));
    const idle = up.filter((s) => s.active === least);
    const server = idle[Math.floor(Math.random() * idle.length)]!;
    server.active++;
    try {
      await sleep(40 + Math.random() * 120);
      if (!server.up) throw new Error('server lost before the order was saved');
      const out = await placeOrder(showId, user, quantity, key);
      changed();
      if (!server.up) throw new Error('order saved, but the reply was lost');
      server.handled++;
      if (out.kind === 'created' || out.kind === 'replayed') return out;
      if (out.kind !== 'sold_out') return { kind: 'failed' };
      state.soldOut++;
      return { kind: 'sold_out' };
    } catch (err) {
      if (server.up) { console.error(err); return { kind: 'failed' }; }
      state.retried++;
    } finally {
      server.active--;
    }
  }
  return { kind: 'down' };
}

// --- Paying -----------------------------------------------------------------

type Message = { job: PayJob; attempt: number };
const queue: Message[] = [];
const DELAYS = [1000, 2000, 4000]; // shorter than the server's, so you can watch
const MAX_ATTEMPTS = 5;
let busyWorkers = 0;

async function relay(shard: number) {
  for (;;) {
    const jobs = await tx(orderShards[shard]!, async (c) => (await c.query<{ payload: PayJob }>(
      'DELETE FROM outbox WHERE id IN (SELECT id FROM outbox ORDER BY id LIMIT 50) RETURNING payload')).rows);
    for (const { payload } of jobs) enqueue({ job: payload, attempt: 1 });
    state.waiting += jobs.length;
    if (jobs.length) changed(); else await sleep(150);
  }
}
function enqueue(m: Message) { queue.push(m); pump(); }
function pump() {
  while (queue.length && busyWorkers < 12) {
    busyWorkers++;
    void work(queue.shift()!).finally(() => { busyWorkers--; pump(); });
  }
}

const breaker = new CircuitBreaker('payments', {
  threshold: 5,
  resetMs: 3000,
  onChange(s) {
    if (s === 'open' && state.circuit === 'closed') log('Payments keep failing, so the circuit opened. Orders wait in the queue.');
    if (s === 'closed') log('Payments answered again. The circuit closed and the queue is draining.');
    state.circuit = s;
    changed();
  },
});

async function callProvider(job: PayJob): Promise<void> {
  state.paymentCalls++;
  await sleep(60 + Math.random() * 120);
  if (!state.paymentsUp) throw new Error('payment provider is down');
  if (!state.charges.has(job.orderId)) state.charges.set(job.orderId, job.amountCents); // idempotent by order id
}

async function work({ job, attempt }: Message) {
  try {
    await retry(() => breaker.run(() => callProvider(job)), 3, 100);
    await settleOrder(job.eventId, job.orderId, true);
    state.waiting--;
  } catch (err) {
    const deferred = err instanceof CircuitOpenError;
    if (deferred || attempt < MAX_ATTEMPTS) {
      setTimeout(enqueue, deferred ? 1500 : DELAYS[Math.min(attempt, 3) - 1], { job, attempt: deferred ? attempt : attempt + 1 });
    } else {
      await markReview(job.eventId, job.orderId);
      state.waiting--;
      log('One payment failed five times. Its seats stay held until someone checks it.');
    }
  }
  changed();
}

// --- Looking ----------------------------------------------------------------

export type Row = { id: string; user: string; quantity: number; status: string };
export async function ordersFor(showId: string): Promise<Row[]> {
  return (await shardFor(showId).query<Row>(
    `SELECT id, user_id AS "user", quantity, status FROM orders WHERE event_id = $1 ORDER BY created_at, id`, [showId])).rows;
}
export async function availableFor(showId: string): Promise<number> {
  return (await shardFor(showId).query<{ available: number }>('SELECT available FROM inventory WHERE event_id = $1', [showId])).rows[0]!.available;
}

/** Recount everything from the databases, like scripts/audit.ts does. */
export async function audit() {
  let seats = 0, left = 0, held = 0, wrong = 0, paid = 0, paidCents = 0;
  for (const shard of orderShards) {
    const inv = (await shard.query<{ total: number; available: number; held: number }>(`
      SELECT i.total, i.available, coalesce((SELECT sum(quantity) FROM orders o WHERE o.event_id = i.event_id AND status <> 'failed'), 0)::int AS held
      FROM inventory i`)).rows;
    for (const r of inv) { seats += r.total; left += r.available; held += r.held; if (r.available + r.held !== r.total) wrong++; }
    const p = (await shard.query<{ n: number; cents: number }>(
      `SELECT count(*)::int AS n, coalesce(sum(amount_cents), 0)::int AS cents FROM orders WHERE status = 'paid'`)).rows[0]!;
    paid += p.n; paidCents += p.cents;
  }
  const chargedCents = [...state.charges.values()].reduce((a, b) => a + b, 0);
  return { seats, left, held, paid, paidCents, charges: state.charges.size, chargedCents, seatsOk: wrong === 0, moneyOk: paid === state.charges.size && paidCents === chargedCents };
}
