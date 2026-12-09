/**
 * The event-loop stall warning's threshold is a setting, yourphr.web.request-log.stall-ms (#909).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STALL_MS, RequestStalls } from '../request-stalls.js';

describe('RequestStalls threshold', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /**
   * Let the watchdog's interval fire once, `lateMs` after it was due — as when the event loop was
   * blocked that long. performance.now() is moved by hand: it does not follow the fake clock here.
   */
  let clock = 0;
  beforeEach(() => {
    clock = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
  });
  function blockedFor(lateMs: number): void {
    clock += 250 + lateMs;
    vi.advanceTimersByTime(250);
  }

  it('defaults to 1,000 ms', () => {
    expect(DEFAULT_STALL_MS).toBe(1000);
    const warnings: string[] = [];
    const stalls = new RequestStalls((m) => warnings.push(m));
    stalls.start();
    stalls.begin({ method: 'GET', path: '/api/secure/summary' });
    blockedFor(600);
    expect(warnings).toEqual([]);
    blockedFor(1200);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^http: event loop stalled for \d+ms; in-flight requests: GET \/api\/secure\/summary$/);
    stalls.stop();
  });

  it('uses the configured threshold, and follows a change while running', () => {
    const warnings: string[] = [];
    let threshold = 500;
    const stalls = new RequestStalls((m) => warnings.push(m), () => threshold);
    stalls.start();
    blockedFor(600);
    expect(warnings).toHaveLength(1);
    threshold = 5000;
    blockedFor(1200);
    expect(warnings).toHaveLength(1);
    stalls.stop();
  });

  it('falls back to the default when the setting is not a positive number', () => {
    const warnings: string[] = [];
    const stalls = new RequestStalls((m) => warnings.push(m), () => 0);
    stalls.start();
    blockedFor(600);
    expect(warnings).toEqual([]);
    blockedFor(1500);
    expect(warnings).toHaveLength(1);
    stalls.stop();
  });
});
