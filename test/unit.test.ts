import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CircuitBreaker, CircuitOpenError, retry } from '../src/resilience.ts';
import { BUCKETS, bucketOf, shardOf } from '../src/shard.ts';

const fail = async () => { throw new Error('boom'); };

test('sharding is stable, in range and roughly even', () => {
  const counts = [0, 0, 0];
  for (let i = 0; i < 30_000; i++) {
    const id = randomUUID();
    const s = shardOf(id, 3);
    assert.equal(s, shardOf(id, 3));
    assert.ok(bucketOf(id) < BUCKETS);
    counts[s]!++;
  }
  for (const c of counts) assert.ok(c > 9000 && c < 11_000, `uneven: ${counts}`);
});

test('breaker opens at the threshold, lets one probe through, then closes', async () => {
  let now = 0, calls = 0;
  const b = new CircuitBreaker('t', { threshold: 3, resetMs: 100, now: () => now });
  for (let i = 0; i < 3; i++) await assert.rejects(b.run(fail), /boom/);
  assert.equal(b.state, 'open');
  await assert.rejects(b.run(async () => calls++), CircuitOpenError);
  assert.equal(calls, 0);

  now = 100;
  let finish!: () => void;
  const probe = b.run(() => new Promise<void>((r) => { finish = r; }));
  await assert.rejects(b.run(async () => calls++), CircuitOpenError); // second caller waits its turn
  finish();
  await probe;
  assert.equal(b.state, 'closed');
});

test('breaker reopens when the probe fails, and stragglers do not close it', async () => {
  let now = 0;
  const b = new CircuitBreaker('t', { threshold: 1, resetMs: 100, now: () => now });
  let finish!: () => void;
  const slow = b.run(() => new Promise<void>((r) => { finish = r; }));
  await assert.rejects(b.run(fail), /boom/);
  finish();
  await slow;
  assert.equal(b.state, 'open');
  now = 100;
  await assert.rejects(b.run(fail), /boom/);
  assert.equal(b.state, 'open');
});

test('retry stops at the limit and never hammers an open circuit', async () => {
  let n = 0;
  assert.equal(await retry(async () => { if (++n < 3) throw new Error('x'); return 'ok'; }, 3, 1), 'ok');
  n = 0;
  await assert.rejects(retry(async () => { n++; throw new Error('x'); }, 3, 1));
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(retry(async () => { n++; throw new CircuitOpenError('t'); }, 3, 1));
  assert.equal(n, 1);
});
