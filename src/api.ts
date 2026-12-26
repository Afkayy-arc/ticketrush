import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { issueToken, safeEqual, userFrom } from './auth.ts';
import { redis, takeToken } from './cache.ts';
import { config } from './config.ts';
import { catalogPrimary, closeDb, shardFor } from './db.ts';
import { BadCursorError, getAvailable, getEvent, listEvents } from './events.ts';
import { httpDuration, ordersTotal, registry } from './metrics.ts';
import { getOrder, ordersOf, placeOrder } from './orders.ts';
import { POSTER, publish } from './queue.ts';
import { presignUpload } from './storage.ts';

// trustProxy: the API is only reachable through nginx, which overwrites X-Forwarded-For.
const app = Fastify({ logger: { level: 'warn' }, trustProxy: true, bodyLimit: 16 * 1024 });
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { type: 'object', properties: { id: uuid, orderId: uuid } } as const;

app.addHook('onSend', async (_req, reply) => { reply.header('x-served-by', hostname()); });
app.addHook('onResponse', async (req, reply) => {
  httpDuration.observe(
    { method: req.method, route: req.routeOptions.url ?? 'unknown', status: reply.statusCode }, reply.elapsedTime / 1000);
});

app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
  if (err instanceof BadCursorError) return reply.code(400).send({ error: err.message });
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
  req.log.error(err);
  // Anything left is a dependency problem. 503 tells clients that retrying is safe and useful.
  return reply.code(503).header('retry-after', '2').send({ error: 'temporarily unavailable' });
});

async function limit(reply: FastifyReply, bucket: string, id: string, rate: number, burst: number) {
  const waitMs = await takeToken(bucket, id, rate, burst);
  if (waitMs > 0) {
    return reply.code(429).header('retry-after', String(Math.ceil(waitMs / 1000))).send({ error: 'too many requests' });
  }
}
const readLimit = (req: FastifyRequest, reply: FastifyReply) =>
  limit(reply, 'read', req.ip, config.readRate, config.readBurst);

function user(req: FastifyRequest): string {
  const id = userFrom(req.headers.authorization);
  if (!id) throw Object.assign(new Error('missing or invalid token'), { statusCode: 401 });
  return id;
}
async function admin(req: FastifyRequest) {
  if (!safeEqual(String(req.headers['x-admin-key'] ?? ''), config.adminKey)) {
    throw Object.assign(new Error('admin key required'), { statusCode: 401 });
  }
}

app.get('/healthz', async () => ({ ok: true }));
app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

// Demo sign-in: hands a token to anyone who asks.
app.post<{ Body: { userId: string } }>('/sessions', {
  onRequest: readLimit,
  schema: { body: { type: 'object', required: ['userId'], properties: { userId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } } } },
}, async (req) => ({ token: issueToken(req.body.userId) }));

app.get<{ Querystring: { city?: string; cursor?: string; limit: number } }>('/events', {
  onRequest: readLimit,
  schema: { querystring: { type: 'object', properties: {
    city: { type: 'string', maxLength: 80 }, cursor: { type: 'string', maxLength: 200 },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
  } } },
}, async (req) => listEvents(req.query.city, req.query.cursor, req.query.limit));

app.get<{ Params: { id: string } }>('/events/:id', { onRequest: readLimit, schema: { params: idParams } }, async (req, reply) => {
  const [event, available] = await Promise.all([getEvent(req.params.id), getAvailable(req.params.id)]);
  return event ? { ...event, available } : reply.code(404).send({ error: 'event not found' });
});

type NewEvent = { name: string; city: string; startsAt: string; priceCents: number; seats: number };
app.post<{ Body: NewEvent }>('/events', {
  onRequest: admin,
  schema: { body: { type: 'object', required: ['name', 'city', 'startsAt', 'priceCents', 'seats'], properties: {
    name: { type: 'string', minLength: 1, maxLength: 200 }, city: { type: 'string', minLength: 1, maxLength: 80 },
    startsAt: { type: 'string', format: 'date-time' },
    priceCents: { type: 'integer', minimum: 1, maximum: 10_000_000 }, seats: { type: 'integer', minimum: 1, maximum: 1_000_000 },
  } } },
}, async (req, reply) => {
  const { name, city, startsAt, priceCents, seats } = req.body;
  const id = randomUUID();
  // Two databases, no distributed transaction. Inventory goes first: if the second
  // write fails we leave an invisible row, never an event that cannot be bought.
  await shardFor(id).query(
    'INSERT INTO inventory (event_id, price_cents, total, available) VALUES ($1, $2, $3, $3)', [id, priceCents, seats]);
  await catalogPrimary.query(
    'INSERT INTO events (id, name, city, starts_at, price_cents) VALUES ($1, $2, $3, $4, $5)', [id, name, city, startsAt, priceCents]);
  return reply.code(201).send({ id });
});

// Posters go from the browser straight to object storage; the API only signs the URL.
app.post<{ Params: { id: string } }>('/events/:id/poster', { onRequest: admin, schema: { params: idParams } }, async (req, reply) => {
  if (!(await getEvent(req.params.id))) return reply.code(404).send({ error: 'event not found' });
  const key = `${req.params.id}/${randomUUID()}`;
  return { key, uploadUrl: await presignUpload(key) };
});
app.post<{ Params: { id: string }; Body: { key: string } }>('/events/:id/poster/complete', {
  onRequest: admin,
  schema: { params: idParams, body: { type: 'object', required: ['key'], properties: { key: { type: 'string', maxLength: 80 } } } },
}, async (req, reply) => {
  if (!req.body.key.startsWith(`${req.params.id}/`)) return reply.code(400).send({ error: 'key does not belong to this event' });
  await publish(POSTER, { eventId: req.params.id, key: req.body.key });
  return reply.code(202).send({ status: 'processing' });
});

app.post<{ Params: { id: string }; Body: { quantity: number }; Headers: { 'idempotency-key': string } }>('/events/:id/orders', {
  onRequest: async (req, reply) => limit(reply, 'buy', user(req), config.buyRate, config.buyBurst),
  schema: {
    params: idParams,
    headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': { type: 'string', minLength: 8, maxLength: 100 } } },
    body: { type: 'object', required: ['quantity'], properties: { quantity: { type: 'integer', minimum: 1, maximum: 8 } } },
  },
}, async (req, reply) => {
  const out = await placeOrder(req.params.id, user(req), req.body.quantity, req.headers['idempotency-key']);
  ordersTotal.inc({ outcome: out.kind });
  switch (out.kind) {
    case 'created': return reply.code(202).send(out.order);
    case 'replayed': return reply.code(200).header('idempotent-replay', 'true').send(out.order);
    case 'sold_out': return reply.code(409).send({ error: 'not enough seats left' });
    case 'not_found': return reply.code(404).send({ error: 'event not found' });
    case 'key_reused': return reply.code(422).send({ error: 'idempotency key was used with a different request' });
  }
});

// The event id is in the path because it says which shard holds the order.
app.get<{ Params: { id: string; orderId: string } }>('/events/:id/orders/:orderId', { onRequest: readLimit, schema: { params: idParams } },
  async (req, reply) => (await getOrder(req.params.id, req.params.orderId, user(req))) ?? reply.code(404).send({ error: 'order not found' }));
app.get('/me/orders', { onRequest: readLimit }, async (req) => ({ orders: await ordersOf(user(req), 50) }));

await app.listen({ host: '0.0.0.0', port: 3000 });

process.once('SIGTERM', async () => {
  await app.close(); // finish requests in flight
  redis.disconnect();
  await closeDb();
  process.exit(0);
});
