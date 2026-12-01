import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixedClock } from './clock.ts';
import { parseIsoTimestamp, type IsoTimestamp } from './date.ts';
import { systemClock } from './system-clock.ts';

function timestamp(input: string): IsoTimestamp {
  const parsed = parseIsoTimestamp(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a timestamp`);
  }
  return parsed.value;
}

// Stands in for the platform Date so that "now" is a value the test chooses. The test guard
// blocks the real clock, so a passing test also shows systemClock reads time through Date.
function stubNow(...instants: number[]): void {
  const queue = [...instants];
  class StubDate extends Date {
    constructor() {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error('test setup: no instant left');
      }
      super(next);
    }
  }
  vi.stubGlobal('Date', StubDate);
}

describe('fixedClock', () => {
  it('reads the same instant every time', () => {
    const clock = fixedClock(timestamp('2026-12-01T18:51:00.000Z'));
    expect(clock.now()).toBe('2026-12-01T18:51:00.000Z');
    expect(clock.now()).toBe('2026-12-01T18:51:00.000Z');
  });
});

describe('systemClock', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the platform time as a canonical IsoTimestamp', () => {
    stubNow(Date.UTC(2026, 11, 1, 18, 51, 0, 120));
    const now = systemClock.now();
    expect(now).toBe('2026-12-01T18:51:00.120Z');
    expect(parseIsoTimestamp(now)).toEqual({ ok: true, value: now });
  });

  it('reads the time again on every call', () => {
    stubNow(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 1, 0, 0, 1, 500));
    expect(systemClock.now()).toBe('2026-12-01T00:00:00.000Z');
    expect(systemClock.now()).toBe('2026-12-01T00:00:01.500Z');
  });
});
