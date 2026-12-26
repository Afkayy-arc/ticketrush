import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { invalidate, redis } from './cache.ts';
import { catalogPrimary, closeDb, orderShards, tx } from './db.ts';
import { ordersTotal, registry } from './metrics.ts';
import { markReview, settleOrder, type PayJob } from './orders.ts';
import { charge } from './payments.ts';
import { channel, consume, PAY, POSTER, publish } from './queue.ts';
import { ensureBuckets, putPoster, readUpload } from './storage.ts';

let stopping = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Move committed outbox rows to RabbitMQ. A crash between publish and commit
 * sends a message twice, which consumers tolerate. SKIP LOCKED lets several
 * workers drain one shard together.
 */
async function relay(shard: number) {
  while (!stopping) {
    try {
      const moved = await tx(orderShards[shard]!, async (c) => {
        const { rows } = await c.query<{ id: string; queue: string; payload: unknown }>(
          'SELECT id, queue, payload FROM outbox ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED');
        if (rows.length) {
          await Promise.all(rows.map((r) => publish(r.queue, r.payload)));
          await c.query('DELETE FROM outbox WHERE id = ANY($1)', [rows.map((r) => r.id)]);
        }
        return rows.length;
      });
      if (!moved) await sleep(200);
    } catch (err) {
      console.error(`relay shard ${shard}`, (err as Error).message);
      await sleep(1000);
    }
  }
}

async function pay(job: PayJob) {
  const paid = await charge(job.orderId, job.userId, job.amountCents);
  if (await settleOrder(job.eventId, job.orderId, paid)) ordersTotal.inc({ outcome: paid ? 'paid' : 'declined' });
}

async function processPoster({ eventId, key }: { eventId: string; key: string }) {
  const original = await readUpload(key);
  const image = await sharp(original, { limitInputPixels: 40_000_000 })
    .rotate().resize({ width: 640, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
  const posterKey = `${eventId}/${createHash('sha256').update(image).digest('hex').slice(0, 16)}.webp`;
  await putPoster(posterKey, image);
  await catalogPrimary.query('UPDATE events SET poster_key = $2 WHERE id = $1', [eventId, posterKey]);
  await invalidate('event', eventId);
}

await ensureBuckets();
const ch = await channel();
ch.on('close', () => { if (!stopping) { console.error('lost rabbit, restarting'); process.exit(1); } });
await consume<PayJob>(PAY, 20, pay, (job) => markReview(job.eventId, job.orderId));
await consume(POSTER, 2, processPoster);
const relays = orderShards.map((_, i) => relay(i));

createServer(async (_req, res) => {
  res.setHeader('content-type', registry.contentType);
  res.end(await registry.metrics());
}).listen(3000);
console.log('worker ready');

process.once('SIGTERM', async () => {
  stopping = true; // unacked messages are redelivered to another worker
  await Promise.all(relays);
  redis.disconnect();
  await closeDb();
  process.exit(0);
});
