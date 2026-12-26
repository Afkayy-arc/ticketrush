// Breaks parts of a live stack and checks that no seat or payment is lost.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { buy, call, compose, ledger, newEvent, PAYMENTS, shardRows, signIn, until } from './helpers.ts';

const faults = (f: object) => call('POST', '/_faults', { base: PAYMENTS, body: f });
const healthy = { errorRate: 0, latencyMs: 20, chargeThenTimeout: 0 };
after(async () => { await faults(healthy); });

const settled = (id: string) => until('orders to settle', 60_000, async () => !ledger(id).held.pending);
async function sell(eventId: string, n: number) {
  const buyers = await Promise.all(Array.from({ length: n }, () => signIn()));
  return Promise.all(buyers.map((b) => buy(eventId, b)));
}
/** Every paid order was charged exactly its amount. The provider dedupes by order id. */
async function assertCharged(eventId: string) {
  const rows = shardRows(`SELECT id, amount_cents FROM orders WHERE event_id = '${eventId}' AND status = 'paid'`);
  for (const [id, amount] of rows) {
    assert.equal((await call('GET', `/_charges/${id}`, { base: PAYMENTS })).body.amountCents, Number(amount));
  }
}

test('payments down: orders are still accepted, the circuit opens, and all are paid after recovery', async () => {
  await faults({ errorRate: 1 });
  const eventId = await newEvent(60);
  assert.ok((await sell(eventId, 60)).every((r) => r.status === 202));
  await new Promise((r) => setTimeout(r, 4000));
  const before = (await call('GET', '/_stats', { base: PAYMENTS })).body.requests;
  await new Promise((r) => setTimeout(r, 3000));
  const during = (await call('GET', '/_stats', { base: PAYMENTS })).body.requests - before;
  assert.ok(during <= 12, `circuit should shield the provider, saw ${during} calls in 3s`);
  await faults(healthy);
  await settled(eventId);
  assert.deepEqual(ledger(eventId), { available: 0, total: 60, held: { paid: 60 } });
  await assertCharged(eventId);
});

test('charged but the reply was lost: retries do not charge twice', async () => {
  const start = (await call('GET', '/_stats', { base: PAYMENTS })).body;
  await faults({ chargeThenTimeout: 0.5 });
  const eventId = await newEvent(30);
  await sell(eventId, 30);
  await settled(eventId);
  await faults(healthy);
  const end = (await call('GET', '/_stats', { base: PAYMENTS })).body;
  assert.ok(end.requests - start.requests > 30, 'the fault should have caused retries');
  assert.equal(end.charges - start.charges, 30);
  assert.equal(ledger(eventId).held.paid, 30);
  await assertCharged(eventId);
});

test('killing an API instance and a worker mid-sale loses nothing', async (t) => {
  const eventId = await newEvent(100);
  const auths = await Promise.all(Array.from({ length: 100 }, () => signIn()));
  const victims = [compose('ps', '-q', 'api').split('\n')[0]!, compose('ps', '-q', 'worker').split('\n')[0]!];
  const { execFile } = await import('node:child_process');
  const killed = new Promise<void>((ok, no) => execFile('docker', ['kill', ...victims], (e) => (e ? no(e) : ok())));
  const results = [];
  let gatewayErrors = 0;
  for (const a of auths) {
    const key = randomUUID();
    let r = await buy(eventId, a, 1, key);
    // What a real client does: same key, so a request that did land is not repeated.
    for (let i = 0; r.status >= 500 && i < 3; i++) { gatewayErrors++; r = await buy(eventId, a, 1, key); }
    results.push(r);
    await new Promise((r) => setTimeout(r, 10));
  }
  await killed;
  compose('up', '-d', '--no-recreate', '--wait', 'api', 'worker');
  assert.ok(results.every((r) => r.status === 202 || r.status === 200), 'every buyer got a seat'); // 200: the first try had landed
  assert.ok(gatewayErrors <= 3, `clients saw ${gatewayErrors} gateway errors`);
  t.diagnostic(`gateway errors seen by clients: ${gatewayErrors}`);
  await settled(eventId);
  assert.deepEqual(ledger(eventId), { available: 0, total: 100, held: { paid: 100 } });
  await assertCharged(eventId);
});

test('Redis down: browsing and buying keep working', async () => {
  const eventId = await newEvent(5), auth = await signIn();
  compose('stop', '-t', '1', 'redis');
  try {
    assert.equal((await call('GET', `/events/${eventId}`)).status, 200);
    assert.equal((await buy(eventId, auth)).status, 202);
  } finally {
    compose('start', 'redis');
  }
  await settled(eventId);
});
