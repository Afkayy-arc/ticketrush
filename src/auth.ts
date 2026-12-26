import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

// ponytail: signed "user.signature" tokens with no expiry or login. Swap for a
// real identity provider before this faces real users.
const sign = (userId: string) => createHmac('sha256', config.tokenSecret).update(userId).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const issueToken = (userId: string) => `${userId}.${sign(userId)}`;

export function userFrom(header: string | undefined): string | null {
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const userId = token.slice(0, dot);
  return safeEqual(token.slice(dot + 1), sign(userId)) ? userId : null;
}
