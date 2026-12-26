// Flash sale: many buyers, few seats. BASE and ADMIN_KEY come from compose.yaml.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
const { BASE, ADMIN_KEY } = __ENV;
const SEATS = 5000, RATE = Number(__ENV.RATE || 300);
const sold = new Counter('sold'), soldOut = new Counter('sold_out');
http.setResponseCallback(http.expectedStatuses(200, 201, 202, 409));
export const options = {
  scenarios: { buy: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: '30s', preAllocatedVUs: 200, maxVUs: 800 } },
  thresholds: { http_req_failed: ['rate<0.01'] },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};
const json = { 'content-type': 'application/json' };
export function setup() {
  const r = http.post(`${BASE}/events`, JSON.stringify({ name: 'Flash sale', city: 'Lahore', startsAt: '2030-01-01T20:00:00Z', priceCents: 5000, seats: SEATS }),
    { headers: { ...json, 'x-admin-key': ADMIN_KEY } });
  const tokens = [];
  for (let i = 0; i < 500; i++) tokens.push(http.post(`${BASE}/sessions`, JSON.stringify({ userId: `load-${i}` }), { headers: json }).json('token'));
  return { id: r.json('id'), tokens };
}
export default function ({ id, tokens }) {
  const r = http.post(`${BASE}/events/${id}/orders`, '{"quantity":1}', { tags: { name: 'buy' },
    headers: { ...json, authorization: `Bearer ${tokens[__ITER % tokens.length]}`, 'idempotency-key': `${__VU}-${__ITER}-${id}` } });
  check(r, { 'sold or sold out': (x) => x.status === 202 || x.status === 409 });
  if (r.status === 202) sold.add(1);
  if (r.status === 409) soldOut.add(1);
}
export function teardown({ id }) { console.log(`event ${id}`); }
