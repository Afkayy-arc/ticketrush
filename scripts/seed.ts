// docker compose exec api node scripts/seed.ts [count]
import { randomUUID } from 'node:crypto';
import { catalogPrimary, closeDb, orderShards } from '../src/db.ts';
import { shardOf } from '../src/shard.ts';

const count = Number(process.argv[2] ?? 20_000);
const cities = ['Lahore', 'Karachi', 'London', 'Berlin', 'Toronto', 'Madrid', 'Tokyo', 'New York'];
const rows = Array.from({ length: count }, (_, i) => ({
  id: randomUUID(), name: `Event ${i + 1}`, city: cities[i % cities.length]!,
  starts_at: new Date(Date.now() + 86_400_000 + Math.random() * 180 * 86_400_000), price_cents: 1500 + (i % 40) * 250,
}));
// Same order as the API: inventory first, then the visible event.
await Promise.all(orderShards.map((shard, s) => shard.query(
  `INSERT INTO inventory (event_id, price_cents, total, available)
   SELECT id, price_cents, 500, 500 FROM json_to_recordset($1) AS r(id uuid, price_cents int)`,
  [JSON.stringify(rows.filter((r) => shardOf(r.id, orderShards.length) === s).map(({ id, price_cents }) => ({ id, price_cents })))])));
await catalogPrimary.query(
  `INSERT INTO events (id, name, city, starts_at, price_cents)
   SELECT * FROM json_to_recordset($1) AS r(id uuid, name text, city text, starts_at timestamptz, price_cents int)`,
  [JSON.stringify(rows)]);
await catalogPrimary.query('ANALYZE events');
console.log(`seeded ${count} events`);
await closeDb();
