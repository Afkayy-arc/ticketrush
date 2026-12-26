import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const API = 'http://localhost:8088';
export const PAYMENTS = 'http://localhost:8090';
try { process.loadEnvFile(); } catch { /* CI may set the variables itself */ }
const adminKey = process.env.ADMIN_KEY!;

export type Res = { status: number; headers: Headers; body: any };
export async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; base?: string } = {}): Promise<Res> {
  const res = await fetch((opts.base ?? API) + path, {
    method,
    headers: { ...(opts.body !== undefined && { 'content-type': 'application/json' }), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
}
export const admin = { 'x-admin-key': adminKey };

export async function newEvent(seats: number, city = 'Lahore'): Promise<string> {
  const r = await call('POST', '/events', { headers: admin, body: {
    name: 'Test event', city, startsAt: new Date(Date.now() + 86_400_000).toISOString(), priceCents: 2500, seats } });
  if (r.status !== 201) throw new Error(`create event: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
export async function signIn(userId = `u-${randomUUID()}`): Promise<{ authorization: string }> {
  const r = await call('POST', '/sessions', { body: { userId } });
  if (r.status !== 200) throw new Error(`sign in: ${r.status}`);
  return { authorization: `Bearer ${r.body.token}` };
}
export const buy = (eventId: string, auth: { authorization: string }, quantity = 1, key: string = randomUUID()) =>
  call('POST', `/events/${eventId}/orders`, { headers: { ...auth, 'idempotency-key': key }, body: { quantity } });

export const compose = (...args: string[]) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();

/** Query both shards directly, so checks do not trust the API under test. */
export function shardRows(sql: string): string[][] {
  return ['orders-0', 'orders-1'].flatMap((s) =>
    compose('exec', '-T', s, 'psql', '-U', 'postgres', '-d', 'orders', '-AtF', '|', '-c', sql).split('\n').filter(Boolean).map((l) => l.split('|')));
}
/** available, total, and seats held per status for one event. */
export function ledger(eventId: string) {
  const inv = shardRows(`SELECT available, total FROM inventory WHERE event_id = '${eventId}'`)[0]!.map(Number);
  const held: Record<string, number> = {};
  for (const [status, n] of shardRows(`SELECT status, sum(quantity) FROM orders WHERE event_id = '${eventId}' GROUP BY 1`)) held[status!] = Number(n);
  return { available: inv[0]!, total: inv[1]!, held };
}
export async function until<T>(what: string, ms: number, fn: () => Promise<T | false | null | undefined>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
