// Runs one model role's API calls one at a time with a fixed pause after each: a call that takes
// 10ms then a 200ms buffer, then the next call. Keeps a run under OpenAI's rate limits; callers can
// still start calls concurrently, they just queue here.
import { sleep } from '../time.ts';

export class CallSpacer {
  private readonly bufferMs: number;
  private tail: Promise<void> = Promise.resolve();

  constructor(bufferMs: number) {
    this.bufferMs = bufferMs;
  }

  run<T>(call: () => Promise<T>): Promise<T> {
    if (this.bufferMs <= 0) return call();
    const result = this.tail.then(call);
    // The buffer follows every call, failed or not.
    this.tail = result.then(() => sleep(this.bufferMs), () => sleep(this.bufferMs));
    return result;
  }
}
