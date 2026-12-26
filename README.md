# TicketRush

A flash-sale ticket store that stays correct under load. It never sells a seat twice, never charges twice, and keeps taking orders while the payment provider is down. The whole system runs on one machine with Docker Compose.

**[Try it in your browser](https://abdullahbuilds.vercel.app/ticketrush)**: buy a ticket, send 1,000 buyers, then switch off a server or the payment provider.

![The demo during a rush](docs/demo.png)

**Measured on a laptop:** 1,052,028 requests in about 64 seconds (16,500/s average), 0 failed, and all 40,000 seats sold exactly once.

![Grafana during the million-request run](docs/dashboard.png)

## The browser demo

`web/` runs two copies of Postgres in the browser ([PGlite](https://pglite.dev)) with this repo's own `src/orders.ts`, `src/resilience.ts`, `src/shard.ts` and `db/orders.sql`. The servers, queue and payment provider are simulated around them. Each visitor gets a private copy, so it shows the logic, not the throughput. The numbers below come from the full stack.

```sh
npm ci && cd web && npm ci && npm run dev
```

## Architecture

```mermaid
flowchart LR
  C[Client] --> LB[nginx<br/>load balancer]
  C -->|posters| CDN[nginx cache<br/>stands in for a CDN]
  C -->|presigned upload| S3
  LB --> API[API x3<br/>stateless]
  API --> R[(Redis<br/>cache + rate limits)]
  API -->|reads| CR[(Catalog replica)]
  API -->|writes| CP[(Catalog primary)]
  CP -.->|streaming replication| CR
  API --> O[(Order shards x2<br/>+ outbox)]
  O -->|relay| Q[[RabbitMQ]]
  Q --> W[Worker x2]
  W -->|timeout, retry,<br/>circuit breaker| P[Payment provider<br/>mock]
  W --> O
  W --> S3[(Object storage)]
  CDN --> S3
```

**Buying a ticket:** one transaction on one shard takes the seats, creates the order and writes an outbox row. The API then answers `202`. A worker relays the outbox row to RabbitMQ, another charges the card, and the order becomes `paid`, or `failed` with the seats released.

## What it covers

| Topic | How it is used here | Where |
|---|---|---|
| Load balancing, stateless servers | nginx `least_conn` over 3 instances, found through DNS, with failover | `infra/lb.conf` |
| Indexes | Composite index `(city, starts_at, id)` with keyset pagination | `db/catalog.sql` |
| Caching | Cache-aside; concurrent misses share one load; jittered TTLs | `src/cache.ts` |
| Replication | Catalog reads use a streaming replica, falling back to the primary for new rows | `src/events.ts` |
| Sharding | Orders and inventory sharded by event through 64 hash buckets | `src/shard.ts` |
| Object storage, CDN | Presigned direct uploads; resized posters with content-hashed names, cached forever | `src/storage.ts`, `infra/cdn.conf` |
| Message queues | Transactional outbox, delay queues for retries, dead-letter queue | `src/queue.ts`, `src/worker.ts` |
| Idempotency | Unique key per order request; order id is the key for the charge; settling happens once | `src/orders.ts` |
| Rate limiting | Token bucket in a Redis Lua script, shared by all instances | `src/cache.ts` |
| Timeouts, retries, circuit breaker | Full-jitter backoff that never retries into an open circuit | `src/resilience.ts` |
| Monitoring | Prometheus metrics and alerts, Grafana dashboard | `infra/` |

## Run it

Needs Docker with about 3 GB of free memory, and Node 24+ for the tests.

```sh
cp .env.example .env
docker compose up -d --build --wait
docker compose exec api node scripts/seed.ts    # 20,000 events
curl 'localhost:8088/events?city=Lahore'
```

Grafana is on [localhost:3005](http://localhost:3005/d/ticketrush), Prometheus on [localhost:9095](http://localhost:9095/alerts), and RabbitMQ on [localhost:15673](http://localhost:15673).

## Load test

70% event pages, 15% listings and 15% purchases, from 100 concurrent k6 clients. The purchases fight over 20 events with 2,000 seats each.

| Request | Count | p50 | p95 | p99 |
|---|---|---|---|---|
| Event page | 734,708 | 4.3 ms | 12.1 ms | 19.3 ms |
| Listing | 158,394 | 4.8 ms | 12.8 ms | 19.7 ms |
| Buy | 156,898 | 7.8 ms | 20.9 ms | 31.7 ms |

- 0 of 1,052,028 requests failed. The API's own counters show the same total.
- 40,000 orders sold and paid; 116,898 buyers were told "sold out".
- `scripts/audit.ts` then checked the databases against the payment provider: 0 events with a wrong seat count, 40,000 charges, matching amounts.
- About 96% of availability lookups and 99.8% of event lookups were answered from cache.

**Read these numbers with care.** Everything, k6 included, shared one Docker VM with 4 CPUs and 6 GB on an Apple silicon Mac, with no real network in between and rate limits raised. A shorter 302,028-request run averaged 12,750/s. In the [raw output](docs/results/million.txt), ignore the 1.87 s maximum: the VM clock stepped by 1.84 s, and the API recorded no request over 250 ms.

```sh
export RATE_READ_PER_SEC=1000000 RATE_READ_BURST=1000000 RATE_BUY_PER_SEC=1000000 RATE_BUY_BURST=1000000
docker compose up -d --wait
docker compose run --rm k6 run /load/million.js
docker compose exec api node scripts/audit.ts
```

## Tests

```sh
npm ci
npm test              # sharding, circuit breaker, retries
npm run test:e2e      # against the running stack, default rate limits
npm run test:chaos    # breaks things on purpose
```

The chaos tests check the books after each failure:

- **Payments down:** 60 orders are accepted, the circuit opens, and all 60 are paid after recovery.
- **Charged, but the reply was lost:** retries do not charge again.
- **An API instance and a worker killed mid-sale:** 100 buyers get 100 seats.
- **Redis down:** browsing and buying still work.

## Decisions and trade-offs

- **Sharded by event, not by user.** Seats and orders for one event share a shard, so selling needs no distributed transaction. The cost: "my orders" asks every shard, and one huge event cannot be split.
- **Outbox instead of publishing from the API.** Writing to Postgres and RabbitMQ separately can lose a payment job if the process dies in between. The outbox can only send it twice, which is harmless here.
- **Unknown payments are not guessed.** If every retry fails, the card may still have been charged. The order goes to `review`, the seats stay held, and `scripts/replay-dead.ts` retries it safely later.
- **The rate limiter fails open.** If Redis is down, requests pass. Overselling is prevented by Postgres, not by Redis.
- **Clients should retry a 502 with the same key.** If an instance dies while nginx refreshes its server list, one request can get a 502. The kill test allows up to 3 and checks that retrying is safe.

## Not production-ready

Sign-in is a demo that gives a token to anyone. The order shards have no replicas, Redis and RabbitMQ are single nodes, and the shard map is fixed at startup. The CDN and payment provider are local stand-ins.

## License

MIT
