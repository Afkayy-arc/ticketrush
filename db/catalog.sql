-- Catalog: read-heavy, small, served from a streaming replica.
CREATE TABLE events (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  city        text NOT NULL,
  starts_at   timestamptz NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents > 0),
  poster_key  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- Keyset pagination: equality column first, then the sort key.
CREATE INDEX events_city_starts_idx ON events (city, starts_at, id);
CREATE INDEX events_starts_idx ON events (starts_at, id);
