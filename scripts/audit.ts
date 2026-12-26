// docker compose exec api node scripts/audit.ts
// Checks the books straight from the databases. Exits 1 if a seat or a payment is wrong.
import { config } from '../src/config.ts';
import { closeDb, orderShards } from '../src/db.ts';

let events = 0, bad = 0, waiting = 0, paid = 0, paidCents = 0, review = 0, failed = 0;
for (const shard of orderShards) {
  const { rows: [r] } = await shard.query(`
    WITH held AS (SELECT event_id, sum(quantity) AS n FROM orders WHERE status <> 'failed' GROUP BY 1)
    SELECT count(*)::int AS events,
      count(*) FILTER (WHERE i.available + coalesce(h.n, 0) <> i.total OR i.available < 0)::int AS bad
    FROM inventory i LEFT JOIN held h USING (event_id)`);
  const { rows: [o] } = await shard.query(`
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS waiting, count(*) FILTER (WHERE status = 'paid')::int AS paid,
      coalesce(sum(amount_cents) FILTER (WHERE status = 'paid'), 0)::float8 AS cents,
      count(*) FILTER (WHERE status = 'review')::int AS review, count(*) FILTER (WHERE status = 'failed')::int AS failed FROM orders`);
  events += r.events; bad += r.bad; waiting += o.waiting; paid += o.paid; paidCents += o.cents; review += o.review; failed += o.failed;
}
// The mock provider forgets its charges when it restarts, so compare within one run.
const provider = await (await fetch(`${config.payments}/_stats`)).json() as { charges: number; totalCents: number };
const report = {
  events, eventsWithWrongSeatCount: bad, orders: { paid, waiting, review, failed }, paidCents,
  provider: { charges: provider.charges, totalCents: provider.totalCents },
};
console.log(JSON.stringify(report, null, 2));
const ok = bad === 0 && waiting === 0 && review === 0 && provider.charges === paid && provider.totalCents === paidCents;
console.log(ok ? 'AUDIT PASSED' : 'AUDIT FAILED');
await closeDb();
process.exit(ok ? 0 : 1);
