// Read traffic: 80% event pages with a few hot events, 20% listings.
import http from 'k6/http';
import { check } from 'k6';
const { BASE } = __ENV;
export const options = {
  scenarios: { browse: { executor: 'constant-vus', vus: Number(__ENV.VUS || 50), duration: '30s' } },
  thresholds: { http_req_failed: ['rate<0.01'] },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};
const cities = ['Lahore', 'Karachi', 'London', 'Berlin'];
export function setup() { return cities.flatMap((c) => http.get(`${BASE}/events?city=${c}&limit=50`).json('events').map((e) => e.id)); }
export default function (ids) {
  const r = Math.random() < 0.8
    ? http.get(`${BASE}/events/${ids[Math.floor(ids.length * Math.random() ** 3)]}`, { tags: { name: 'event' } })
    : http.get(`${BASE}/events?city=${cities[__ITER % 4]}`, { tags: { name: 'list' } });
  check(r, { ok: (x) => x.status === 200 });
}
