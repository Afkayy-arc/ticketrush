// Just over one million requests: 70% event pages, 15% listings, 15% purchases.
// The purchases fight over 20 events with 2,000 seats each, so most end in "sold out".
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
const { BASE, ADMIN_KEY } = __ENV;
const EVENTS = 20, SEATS = 2000, USERS = 2000;
const sold = new Counter('sold'), soldOut = new Counter('sold_out');
http.setResponseCallback(http.expectedStatuses(200, 201, 202, 409));
export const options = {
  setupTimeout: '2m',
  scenarios: { mix: { executor: 'shared-iterations', vus: Number(__ENV.VUS || 100), iterations: Number(__ENV.TOTAL || 1050000), maxDuration: '30m' } },
  thresholds: {
    http_req_failed: ['rate<0.001'], checks: ['rate>0.999'],
    'http_req_duration{name:event}': ['p(95)<250'], 'http_req_duration{name:list}': ['p(95)<250'], 'http_req_duration{name:buy}': ['p(95)<500'],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};
const json = { 'content-type': 'application/json' };
const cities = ['Lahore', 'Karachi', 'London', 'Berlin', 'Toronto', 'Madrid', 'Tokyo', 'New York'];
export function setup() {
  const sale = [], tokens = [];
  for (let i = 0; i < EVENTS; i++) {
    sale.push(http.post(`${BASE}/events`, JSON.stringify({ name: `Sale ${i}`, city: 'Lahore', startsAt: '2030-01-01T20:00:00Z', priceCents: 5000, seats: SEATS }),
      { headers: { ...json, 'x-admin-key': ADMIN_KEY } }).json('id'));
  }
  for (let i = 0; i < USERS; i++) tokens.push(http.post(`${BASE}/sessions`, JSON.stringify({ userId: `load-${i}` }), { headers: json }).json('token'));
  const pages = cities.flatMap((c) => http.get(`${BASE}/events?city=${encodeURIComponent(c)}&limit=50`).json('events').map((e) => e.id)).concat(sale);
  return { sale, tokens, pages };
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];
export default function ({ sale, tokens, pages }) {
  const r = Math.random();
  if (r < 0.7) {
    check(http.get(`${BASE}/events/${pick(pages)}`, { tags: { name: 'event' } }), { 'event 200': (x) => x.status === 200 });
  } else if (r < 0.85) {
    check(http.get(`${BASE}/events?city=${encodeURIComponent(pick(cities))}`, { tags: { name: 'list' } }), { 'list 200': (x) => x.status === 200 });
  } else {
    const id = pick(sale);
    const res = http.post(`${BASE}/events/${id}/orders`, '{"quantity":1}', { tags: { name: 'buy' },
      headers: { ...json, authorization: `Bearer ${pick(tokens)}`, 'idempotency-key': `${id}-${__VU}-${__ITER}` } });
    check(res, { 'sold or sold out': (x) => x.status === 202 || x.status === 409 });
    if (res.status === 202) sold.add(1);
    if (res.status === 409) soldOut.add(1);
  }
}
