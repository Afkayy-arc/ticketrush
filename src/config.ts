function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name}`);
  return v;
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(v)) throw new Error(`env var ${name} is not a number`);
  return v;
}

export const config = {
  catalogPrimary: need('CATALOG_PRIMARY_URL'),
  catalogReplica: need('CATALOG_REPLICA_URL'),
  orderShards: need('ORDER_SHARD_URLS').split(','),
  redis: need('REDIS_URL'),
  rabbit: need('RABBIT_URL'),
  payments: need('PAYMENTS_URL'),
  s3: need('S3_URL'),
  s3Public: need('S3_PUBLIC_URL'),
  s3Key: need('S3_ACCESS_KEY'),
  s3Secret: need('S3_SECRET_KEY'),
  cdnPublic: need('CDN_PUBLIC_URL'),
  tokenSecret: need('TOKEN_SECRET'),
  adminKey: need('ADMIN_KEY'),
  poolSize: num('PG_POOL_SIZE', 10),
  // Token buckets: sustained rate per second and burst.
  readRate: num('RATE_READ_PER_SEC', 100),
  readBurst: num('RATE_READ_BURST', 200),
  buyRate: num('RATE_BUY_PER_SEC', 1),
  buyBurst: num('RATE_BUY_BURST', 5),
};
