import amqp, { type ConfirmChannel } from 'amqplib';
import { config } from './config.ts';
import { jobs } from './metrics.ts';
import { CircuitOpenError } from './resilience.ts';

export const PAY = 'orders.pay';
export const POSTER = 'posters.process';
export const QUEUES = [PAY, POSTER];
export const DELAYS = [1000, 5000, 15_000];
export const MAX_ATTEMPTS = 5;
const retryQueue = (q: string, ms: number) => `${q}.retry.${ms}`;
export const deadQueue = (q: string) => `${q}.dead`;

async function declare(ch: ConfirmChannel) {
  for (const q of QUEUES) {
    await ch.assertQueue(q, { durable: true });
    await ch.assertQueue(deadQueue(q), { durable: true });
    // Delay queues: a message waits out the TTL, then is dead-lettered back to
    // the work queue. One queue per delay, because RabbitMQ only expires from the head.
    for (const ms of DELAYS) {
      await ch.assertQueue(retryQueue(q, ms), {
        durable: true,
        arguments: { 'x-message-ttl': ms, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': q },
      });
    }
  }
}

let current: Promise<ConfirmChannel> | undefined;

/** Shared channel, reopened on next use after the broker goes away. */
export function channel(): Promise<ConfirmChannel> {
  current ??= (async () => {
    const conn = await amqp.connect(config.rabbit, { timeout: 3000 });
    const reset = () => { current = undefined; };
    conn.on('error', (e: Error) => console.error('rabbit error', e.message));
    conn.on('close', reset);
    const ch = await conn.createConfirmChannel();
    ch.on('error', (e: Error) => { console.error('rabbit channel error', e.message); conn.close().catch(() => {}); });
    await declare(ch);
    return ch;
  })().catch((err) => { current = undefined; throw err; });
  return current;
}

/** Resolves once the broker has confirmed the message. */
export async function publish(queue: string, payload: unknown, attempt = 1): Promise<void> {
  const ch = await channel();
  await new Promise<void>((resolve, reject) => {
    ch.sendToQueue(queue, Buffer.from(JSON.stringify(payload)), { persistent: true, headers: { attempt } },
      (err) => (err ? reject(err) : resolve()));
  });
}

type Handler<T> = (payload: T) => Promise<void>;

/**
 * At-least-once consumer. A failed message goes to a delay queue, and after
 * MAX_ATTEMPTS to the dead queue. An open circuit costs no attempt: the message
 * was never tried.
 */
export async function consume<T>(queue: string, prefetch: number, handler: Handler<T>, onDead?: Handler<T>): Promise<void> {
  const ch = await channel();
  await ch.prefetch(prefetch);
  await ch.consume(queue, async (msg) => {
    if (!msg) return;
    try {
      const payload = JSON.parse(msg.content.toString()) as T;
      const attempt = Number(msg.properties.headers?.attempt ?? 1);
      try {
        await handler(payload);
        jobs.inc({ queue, result: 'ok' });
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          jobs.inc({ queue, result: 'deferred' });
          await publish(retryQueue(queue, DELAYS[1]!), payload, attempt);
        } else if (attempt < MAX_ATTEMPTS) {
          console.warn(`${queue}: attempt ${attempt} failed, will retry:`, (err as Error).message);
          jobs.inc({ queue, result: 'retry' });
          await publish(retryQueue(queue, DELAYS[Math.min(attempt, DELAYS.length) - 1]!), payload, attempt + 1);
        } else {
          console.error(`${queue}: giving up`, (err as Error).message);
          jobs.inc({ queue, result: 'dead' });
          await onDead?.(payload);
          await publish(deadQueue(queue), payload);
        }
      }
      ch.ack(msg);
    } catch (err) {
      // Could not even park the message (broker or DB trouble): put it back.
      console.error(`${queue}: requeue`, (err as Error).message);
      setTimeout(() => { try { ch.nack(msg); } catch { /* channel gone, broker redelivers */ } }, 1000);
    }
  });
}
