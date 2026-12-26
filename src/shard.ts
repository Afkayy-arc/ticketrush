// Keys hash to a fixed number of buckets, and buckets map to shards. Adding a
// shard moves whole buckets instead of rehashing every key.
export const BUCKETS = 64;

// FNV-1a with a final mix. Plain arithmetic, so the browser demo shards the same way.
export function bucketOf(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  return ((h ^ (h >>> 13)) >>> 0) % BUCKETS;
}

// ponytail: contiguous ranges computed from the shard count. A live reshard needs
// a stored bucket->shard map so buckets can move one at a time.
export function shardOf(key: string, shardCount: number): number {
  return Math.floor((bucketOf(key) * shardCount) / BUCKETS);
}
