import { CreateBucketCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.ts';

const client = (endpoint: string) => new S3Client({
  endpoint,
  region: 'us-east-1',
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED', // keep presigned PUTs plain
  responseChecksumValidation: 'WHEN_REQUIRED',
  credentials: { accessKeyId: config.s3Key, secretAccessKey: config.s3Secret },
});
const s3 = client(config.s3);
const signer = client(config.s3Public); // signs offline, for the host browsers use

export const UPLOADS = 'uploads'; // private originals
export const POSTERS = 'posters'; // public, read through the CDN
export const MAX_UPLOAD = 5 * 1024 * 1024;

export const presignUpload = (key: string) =>
  getSignedUrl(signer, new PutObjectCommand({ Bucket: UPLOADS, Key: key }), { expiresIn: 300 });

export async function readUpload(key: string): Promise<Uint8Array> {
  const head = await s3.send(new HeadObjectCommand({ Bucket: UPLOADS, Key: key }));
  if ((head.ContentLength ?? 0) > MAX_UPLOAD) throw new Error('upload too large');
  const obj = await s3.send(new GetObjectCommand({ Bucket: UPLOADS, Key: key }));
  return obj.Body!.transformToByteArray();
}

/** Keys contain a content hash, so the CDN may cache them forever. */
export const putPoster = (key: string, body: Uint8Array) =>
  s3.send(new PutObjectCommand({
    Bucket: POSTERS, Key: key, Body: body, ContentType: 'image/webp',
    CacheControl: 'public, max-age=31536000, immutable',
  }));

export async function ensureBuckets(): Promise<void> {
  for (const Bucket of [UPLOADS, POSTERS]) {
    await s3.send(new CreateBucketCommand({ Bucket })).catch((err: Error) => {
      if (!/^BucketAlready/.test(err.name)) throw err;
    });
  }
}
