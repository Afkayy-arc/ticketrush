import { createHash } from 'node:crypto';

// Keys hash to a fixed number of buckets, and buckets map to shards. Adding a
// shard moves whole buckets instead of rehashing every key.
export const BUCKETS = 64;

export function bucketOf(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0) % BUCKETS;
}

// ponytail: contiguous ranges computed from the shard count. A live reshard needs
// a stored bucket->shard map so buckets can move one at a time.
export function shardOf(key: string, shardCount: number): number {
  return Math.floor((bucketOf(key) * shardCount) / BUCKETS);
}
