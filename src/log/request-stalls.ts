interface InFlightRequest {
  method: string;
  path: string;
}

const POLL_MS = 250;
const STALL_MS = 1000;
const MAX_REQUESTS_IN_WARNING = 5;

/** Report scheduler delay and the requests that were in flight when it was detected. */
export class RequestStalls {
  private readonly active = new Set<InFlightRequest>();
  private timer: NodeJS.Timeout | undefined;
  private nextTick = 0;

  constructor(private readonly warn: (message: string) => void) {}

  start(): void {
    if (this.timer) return;
    this.nextTick = performance.now() + POLL_MS;
    this.timer = setInterval(() => this.check(true), POLL_MS).unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.active.clear();
  }

  begin(request: InFlightRequest): void {
    // A request accepted after the stall is not part of the in-flight snapshot.
    this.check();
    this.active.add(request);
  }

  end(request: InFlightRequest): void {
    if (!this.active.has(request)) return;
    // A response may finish before the overdue timer runs. Check before removing it.
    this.check();
    this.active.delete(request);
  }

  private check(tick = false): void {
    if (!this.timer) return;
    const now = performance.now();
    const late = now - this.nextTick;
    if (tick || late >= STALL_MS) this.nextTick = now + POLL_MS;
    if (late < STALL_MS) return;

    const requests: string[] = [];
    for (const { method, path } of this.active) {
      requests.push(`${method} ${path.slice(0, 160)}`);
      if (requests.length === MAX_REQUESTS_IN_WARNING) break;
    }
    const remaining = this.active.size - requests.length;
    const sample = requests.length ? requests.join(', ') : 'none';
    this.warn(`http: event loop stalled for ${Math.round(late)}ms; in-flight requests: ${sample}${remaining ? ` (+${remaining} more)` : ''}`);
  }
}
