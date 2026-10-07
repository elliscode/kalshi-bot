import { sleep } from '../time.ts';

// Spaces calls at least minIntervalMs apart (Kalshi rate limits).
export class Throttle {
  private readonly minIntervalMs: number;
  private nextSlot = 0;

  constructor(minIntervalMs: number) {
    this.minIntervalMs = minIntervalMs;
  }

  async wait(): Promise<void> {
    const now = Date.now();
    const delay = this.nextSlot - now;
    this.nextSlot = Math.max(now, this.nextSlot) + this.minIntervalMs;
    if (delay > 0) await sleep(delay);
  }
}
