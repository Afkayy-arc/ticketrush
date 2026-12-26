import { config } from './config.ts';
import { breakerState } from './metrics.ts';
import { CircuitBreaker, retry } from './resilience.ts';

const LEVEL = { closed: 0, 'half-open': 1, open: 2 };
breakerState.set({ name: 'payments' }, 0);
const breaker = new CircuitBreaker('payments', {
  threshold: 5,
  resetMs: 5000,
  onChange: (s) => { console.log(`circuit payments: ${s}`); breakerState.set({ name: 'payments' }, LEVEL[s]); },
});

/**
 * Returns whether the card was charged. A decline is an answer, not a failure.
 * The order id is the provider's idempotency key: after a timeout we cannot know
 * if the charge went through, and with the key it is safe to simply ask again.
 */
export function charge(orderId: string, userId: string, amountCents: number): Promise<boolean> {
  return retry(() => breaker.run(async () => {
    const res = await fetch(`${config.payments}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': orderId },
      body: JSON.stringify({ userId, amountCents }),
      signal: AbortSignal.timeout(1000),
    });
    await res.arrayBuffer(); // drain, so the connection is reused
    if (res.status === 402) return false;
    if (!res.ok) throw new Error(`payments responded ${res.status}`);
    return true;
  }), 3, 100);
}
