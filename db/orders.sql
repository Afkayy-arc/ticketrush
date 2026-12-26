-- Applied to every order shard. Everything about one event lives on one shard,
-- so "take seats + create order + queue payment" is a single local transaction.
CREATE TABLE inventory (
  event_id    uuid PRIMARY KEY,
  price_cents integer NOT NULL CHECK (price_cents > 0),
  total       integer NOT NULL CHECK (total > 0),
  available   integer NOT NULL CHECK (available >= 0 AND available <= total)
);

CREATE TABLE orders (
  id              uuid PRIMARY KEY,
  event_id        uuid NOT NULL REFERENCES inventory,
  user_id         text NOT NULL,
  quantity        integer NOT NULL CHECK (quantity > 0),
  amount_cents    integer NOT NULL,
  -- review: payment outcome unknown after all retries; seats stay held.
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','review')),
  idempotency_key text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, event_id, idempotency_key)
);
CREATE INDEX orders_user_created_idx ON orders (user_id, created_at DESC);
CREATE INDEX orders_event_idx ON orders (event_id);

-- Transactional outbox: written with the order, published to RabbitMQ later.
CREATE TABLE outbox (
  id      bigserial PRIMARY KEY,
  queue   text NOT NULL,
  payload jsonb NOT NULL
);
