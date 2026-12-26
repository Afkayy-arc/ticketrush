// Stand-in for a payment provider, with faults you can switch on.
import Fastify from 'fastify';

const app = Fastify();
const charges = new Map<string, number>(); // idempotency key -> amount
let requests = 0;
let faults = { errorRate: 0, latencyMs: 20, chargeThenTimeout: 0 };

app.post<{ Body: { userId: string; amountCents: number } }>('/charges', async (req, reply) => {
  requests++;
  await new Promise((r) => setTimeout(r, faults.latencyMs));
  if (Math.random() < faults.errorRate) return reply.code(500).send({ error: 'injected failure' });
  if (req.body.userId.startsWith('declined-')) return reply.code(402).send({ error: 'card declined' });
  const key = String(req.headers['idempotency-key']);
  if (!charges.has(key)) {
    charges.set(key, req.body.amountCents);
    // The nasty case: money moved, but the caller never hears about it.
    if (Math.random() < faults.chargeThenTimeout) await new Promise((r) => setTimeout(r, 1500));
  }
  return { charged: true };
});
app.post<{ Body: Partial<typeof faults> }>('/_faults', async (req) => (faults = { ...faults, ...req.body }));
app.get('/_stats', async () => ({
  requests, charges: charges.size, totalCents: [...charges.values()].reduce((a, b) => a + b, 0),
}));
app.get<{ Params: { id: string } }>('/_charges/:id', async (req) => ({ amountCents: charges.get(req.params.id) ?? null }));

await app.listen({ host: '0.0.0.0', port: 3000 });
process.once('SIGTERM', () => process.exit(0));
