// Runs against a live stack: docker compose up -d --wait
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { admin, API, buy, call, ledger, newEvent, PAYMENTS, signIn, until } from './helpers.ts';

test('requests are spread over several API instances', async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) seen.add((await call('GET', '/healthz')).headers.get('x-served-by')!);
  assert.ok(seen.size >= 2, `only saw ${[...seen]}`);
  assert.equal((await call('GET', '/metrics')).status, 404); // internal only
});

test('an order is accepted, then paid in the background', async () => {
  const eventId = await newEvent(10), auth = await signIn();
  const placed = await buy(eventId, auth, 2);
  assert.equal(placed.status, 202);
  assert.equal(placed.body.amountCents, 5000);
  await until('payment', 10_000, async () => (await call('GET', `/events/${eventId}/orders/${placed.body.id}`, { headers: auth })).body.status === 'paid');
  assert.equal((await call('GET', `/_charges/${placed.body.id}`, { base: PAYMENTS })).body.amountCents, 5000);
  assert.equal((await call('GET', '/me/orders', { headers: auth })).body.orders[0].id, placed.body.id);
  // Another user cannot see it.
  assert.equal((await call('GET', `/events/${eventId}/orders/${placed.body.id}`, { headers: await signIn() })).status, 404);
});

test('a declined card releases the seats', async () => {
  const eventId = await newEvent(3), auth = await signIn(`declined-${randomUUID()}`);
  const placed = await buy(eventId, auth, 3);
  await until('decline', 10_000, async () => (await call('GET', `/events/${eventId}/orders/${placed.body.id}`, { headers: auth })).body.status === 'failed');
  assert.equal(ledger(eventId).available, 3);
});

test('the same idempotency key buys once, even when sent in parallel', async () => {
  const eventId = await newEvent(50), auth = await signIn(), key = randomUUID();
  const all = await Promise.all(Array.from({ length: 5 }, () => buy(eventId, auth, 2, key)));
  assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 200, 200, 202]);
  assert.equal(new Set(all.map((r) => r.body.id)).size, 1);
  assert.equal(ledger(eventId).available, 48);
});

test('reusing a key for a different request is refused', async () => {
  const eventId = await newEvent(50), auth = await signIn(), key = randomUUID();
  assert.equal((await buy(eventId, auth, 1, key)).status, 202);
  assert.equal((await buy(eventId, auth, 2, key)).status, 422);
});

test('100 buyers for 20 seats: exactly 20 are sold', async () => {
  const eventId = await newEvent(20);
  const buyers = await Promise.all(Array.from({ length: 100 }, () => signIn()));
  const codes = (await Promise.all(buyers.map((a) => buy(eventId, a)))).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 202).length, 20);
  assert.equal(codes.filter((c) => c === 409).length, 80);
  assert.equal(ledger(eventId).available, 0);
});

test('one user hammering buy gets 429 with retry-after', async () => {
  const eventId = await newEvent(50), auth = await signIn();
  const all = await Promise.all(Array.from({ length: 15 }, () => buy(eventId, auth)));
  const limited = all.filter((r) => r.status === 429);
  assert.ok(limited.length >= 8, `only ${limited.length} limited`);
  assert.ok(Number(limited[0]!.headers.get('retry-after')) >= 1);
});

test('listing pages through a city without gaps or repeats', async () => {
  const city = `City-${randomUUID()}`;
  const ids = await Promise.all(Array.from({ length: 7 }, () => newEvent(1, city)));
  await until('replica', 5000, async () => (await call('GET', `/events?city=${city}`)).body.events.length === 7);
  const seen: string[] = [];
  let cursor = '';
  do {
    const page = (await call('GET', `/events?city=${city}&limit=3${cursor && `&cursor=${cursor}`}`)).body;
    seen.push(...page.events.map((e: { id: string }) => e.id));
    cursor = page.next ?? '';
  } while (cursor);
  assert.deepEqual([...seen].sort(), [...ids].sort());
  assert.equal((await call('GET', '/events?cursor=garbage')).status, 400);
});

test('poster: direct upload, background resize, served from the CDN cache', async () => {
  const eventId = await newEvent(1);
  const { key, uploadUrl } = (await call('POST', `/events/${eventId}/poster`, { headers: admin })).body;
  const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#c2410c' } }).png().toBuffer();
  assert.equal((await fetch(uploadUrl, { method: 'PUT', body: new Uint8Array(png) })).status, 200);
  assert.equal((await fetch(uploadUrl.split('?')[0])).status, 403); // originals stay private
  assert.equal((await call('POST', `/events/${eventId}/poster/complete`, { headers: admin, body: { key } })).status, 202);
  const url = await until('poster', 45_000, /* the store's first write after a fresh start takes ~13s */ async () => (await call('GET', `/events/${eventId}`)).body.posterUrl as string | null);
  const first = await fetch(url), second = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal((await sharp(Buffer.from(await first.arrayBuffer())).metadata()).width, 640);
  assert.equal(second.headers.get('x-cache'), 'HIT');
  assert.match(second.headers.get('cache-control')!, /immutable/);
});

test('bad input and missing credentials are refused', async () => {
  const eventId = await newEvent(5), auth = await signIn();
  assert.equal((await buy(eventId, { authorization: 'Bearer someone.forged' })).status, 401);
  assert.equal((await buy(eventId, auth, 0)).status, 400);
  assert.equal((await buy(randomUUID(), auth)).status, 404);
  assert.equal((await call('GET', '/events/not-a-uuid')).status, 400);
  assert.equal((await call('POST', '/events', { body: {} })).status, 401);
  assert.equal((await fetch(`${API}/events/${eventId}/orders`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"quantity":1}' })).status, 400);
});
