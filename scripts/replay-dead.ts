// docker compose exec worker node scripts/replay-dead.ts [queue]
// Sends dead messages back to their work queue. Safe to repeat: charging and settling are idempotent.
import { redis } from '../src/cache.ts';
import { closeDb } from '../src/db.ts';
import { channel, deadQueue, PAY, publish, QUEUES } from '../src/queue.ts';

const queue = process.argv[2] ?? PAY;
if (!QUEUES.includes(queue)) throw new Error(`unknown queue, expected one of ${QUEUES.join(', ')}`);
const ch = await channel();
let n = 0;
for (let msg; (msg = await ch.get(deadQueue(queue))); n++) {
  await publish(queue, JSON.parse(msg.content.toString()));
  ch.ack(msg);
}
await ch.waitForConfirms();
await ch.close();
console.log(`replayed ${n} messages to ${queue}`);
redis.disconnect();
await closeDb();
process.exit(0);
