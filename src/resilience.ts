// Timeout + retry with jitter + circuit breaker, for calls to other services.

export class CircuitOpenError extends Error {
  constructor(name: string) { super(`circuit ${name} is open`); }
}

export type BreakerState = 'closed' | 'open' | 'half-open';

export class CircuitBreaker {
  state: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private name: string;
  private opts: { threshold: number; resetMs: number; now?: () => number; onChange?: (s: BreakerState) => void };

  constructor(name: string, opts: CircuitBreaker['opts']) {
    this.name = name;
    this.opts = opts;
  }

  // Read through a method: other calls change the state while one is awaiting.
  private current(): BreakerState { return this.state; }
  private now() { return (this.opts.now ?? Date.now)(); }
  private set(s: BreakerState) {
    if (s !== this.state) { this.state = s; this.opts.onChange?.(s); }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      if (this.now() - this.openedAt < this.opts.resetMs) throw new CircuitOpenError(this.name);
      this.set('half-open'); // this caller is the single probe
    } else if (this.state === 'half-open') {
      throw new CircuitOpenError(this.name);
    }
    try {
      const out = await fn();
      // A slow success that started before the circuit opened must not close it.
      if (this.current() !== 'open') { this.failures = 0; this.set('closed'); }
      return out;
    } catch (err) {
      if (this.current() === 'open') throw err; // a straggler; already open
      this.failures++;
      if (this.current() === 'half-open' || this.failures >= this.opts.threshold) {
        this.openedAt = this.now();
        this.set('open');
      }
      throw err;
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Full-jitter exponential backoff. Never retries into an open circuit. */
export async function retry<T>(fn: () => Promise<T>, attempts: number, baseMs: number): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || err instanceof CircuitOpenError) throw err;
      await sleep(Math.random() * baseMs * 2 ** (i - 1));
    }
  }
}
