import client from '@prometheus-io/client';

client.collectDefaultMetrics();
export const registry = client.register;

export const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds', help: 'HTTP latency by route',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
});
export const cacheRequests = new client.Counter({
  name: 'cache_requests_total', help: 'Cache lookups', labelNames: ['cache', 'result'],
});
export const rateLimited = new client.Counter({
  name: 'rate_limited_total', help: 'Requests rejected with 429', labelNames: ['bucket'],
});
export const ordersTotal = new client.Counter({
  name: 'orders_total', help: 'Order outcomes', labelNames: ['outcome'],
});
export const jobs = new client.Counter({
  name: 'jobs_total', help: 'Queue messages handled', labelNames: ['queue', 'result'],
});
export const breakerState = new client.Gauge({
  name: 'circuit_state', help: '0 closed, 1 half-open, 2 open', labelNames: ['name'],
});
