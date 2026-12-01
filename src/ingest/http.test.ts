import { describe, expect, it } from 'vitest';
import {
  createHttpClient,
  DEFAULT_USER_AGENT,
  isSecHost,
  systemTimer,
  userAgentFrom,
  type Timer,
  type Transport,
  type WireRequest,
  type WireResult,
} from './http.ts';

// A clock that only moves when the client sleeps, so waits can be read off exactly.
function fakeTimer(epochStart = Date.UTC(2026, 11, 1)): Timer & { readonly sleeps: number[] } {
  let now = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    monotonicMs: () => now,
    epochMs: () => epochStart + now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

function response(status: number, body = '', retryAfter: string | null = null): WireResult {
  return {
    kind: 'response',
    url: 'https://example.test/final',
    status,
    contentType: 'application/json',
    retryAfter,
    body: new TextEncoder().encode(body),
  };
}

// A transport that answers from a script and records what it was sent and when.
function scripted(
  answers: readonly WireResult[],
  timer: Timer,
): Transport & { readonly sent: { request: WireRequest; at: number }[] } {
  const sent: { request: WireRequest; at: number }[] = [];
  const transport = (request: WireRequest): Promise<WireResult> => {
    const answer = answers[sent.length];
    sent.push({ request, at: timer.monotonicMs() });
    if (answer === undefined) {
      throw new Error('the script ran out');
    }
    return Promise.resolve(answer);
  };
  return Object.assign(transport, { sent });
}

const ecfr = 'https://www.ecfr.gov/api/versioner/v1/titles.json';
const sec = 'https://data.sec.gov/submissions/CIK0000320193.json';

describe('createHttpClient', () => {
  it('sends the configured identity and the Accept header, and returns the 2xx body', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200, '{"a":1}')], timer);
    const client = createHttpClient({ userAgent: 'habitat/0.1 ops@example.com', transport, timer });
    const result = await client.get({ url: sec, accept: 'application/json' });
    expect(result).toEqual({
      ok: true,
      value: {
        url: 'https://example.test/final',
        status: 200,
        contentType: 'application/json',
        body: new TextEncoder().encode('{"a":1}'),
      },
    });
    expect(transport.sent[0]?.request.headers).toEqual({
      'user-agent': 'habitat/0.1 ops@example.com',
      accept: 'application/json',
    });
  });

  it('refuses an SEC host before sending anything while no identity is configured', async () => {
    const timer = fakeTimer();
    const transport = scripted([], timer);
    const client = createHttpClient({ userAgent: undefined, transport, timer });
    const result = await client.get({ url: sec, accept: 'application/json' });
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'E_SEC_UA',
        url: sec,
        status: null,
        message:
          'E_SEC_UA: set HABITAT_USER_AGENT="habitat/0.1 you@example.com" (SEC fair-access policy)',
      },
    });
    expect(transport.sent).toHaveLength(0);
  });

  it('sends the default identity to other hosts while none is configured', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200)], timer);
    const client = createHttpClient({ userAgent: undefined, transport, timer });
    expect((await client.get({ url: ecfr, accept: 'application/json' })).ok).toBe(true);
    expect(transport.sent[0]?.request.headers['user-agent']).toBe(DEFAULT_USER_AGENT);
    expect(DEFAULT_USER_AGENT).toBe('habitat-dev/0.1');
  });

  it('spaces requests to one host by its rate: SEC 5 a second, eCFR 1 a second', async () => {
    const timer = fakeTimer();
    const transport = scripted(
      Array.from({ length: 6 }, () => response(200)),
      timer,
    );
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    for (let i = 0; i < 3; i += 1) {
      await client.get({ url: sec, accept: 'application/json' });
    }
    const secTimes = transport.sent.map((s) => s.at);
    for (let i = 0; i < 3; i += 1) {
      await client.get({ url: ecfr, accept: 'application/json' });
    }
    const ecfrTimes = transport.sent.slice(3).map((s) => s.at);
    expect(secTimes).toEqual([0, 200, 400]);
    expect(ecfrTimes.map((t) => t - (ecfrTimes[0] ?? 0))).toEqual([0, 1000, 2000]);
  });

  it('keeps one bucket per host, so a slow host does not hold back another', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200), response(200)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    await client.get({ url: ecfr, accept: 'application/json' });
    await client.get({ url: sec, accept: 'application/json' });
    expect(transport.sent.map((s) => s.at)).toEqual([0, 0]);
  });

  it('takes its rates and fallback from the options', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200), response(200)], timer);
    const client = createHttpClient({
      userAgent: 'ua',
      transport,
      timer,
      rates: [],
      defaultPerSecond: 4,
    });
    await client.get({ url: ecfr, accept: 'a' });
    await client.get({ url: ecfr, accept: 'a' });
    expect(transport.sent.map((s) => s.at)).toEqual([0, 250]);
  });

  it('retries 429 and 5xx with a doubling backoff, then returns the success', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(503), response(500), response(200, 'x')], timer);
    const client = createHttpClient({
      userAgent: 'ua',
      transport,
      timer,
      rates: [],
      defaultPerSecond: 1000,
    });
    const result = await client.get({ url: ecfr, accept: 'a' });
    expect(result.ok).toBe(true);
    expect(timer.sleeps).toEqual([1000, 2000]);
  });

  it('waits exactly as long as Retry-After asks, in seconds or as an HTTP date', async () => {
    const timer = fakeTimer();
    const transport = scripted(
      [response(429, '', '3'), response(429, '', 'Tue, 01 Dec 2026 00:00:10 GMT'), response(200)],
      timer,
    );
    const client = createHttpClient({
      userAgent: 'ua',
      transport,
      timer,
      rates: [],
      defaultPerSecond: 1000,
    });
    expect((await client.get({ url: ecfr, accept: 'a' })).ok).toBe(true);
    // The date is 10 s after the epoch start; 3 s have passed by the second answer.
    expect(timer.sleeps).toEqual([3000, 7000]);
  });

  it('fails with E_HTTP_STATUS and the last status once the attempts are used up', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(503), response(503), response(503), response(503)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    const result = await client.get({ url: ecfr, accept: 'a' });
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'E_HTTP_STATUS',
        url: ecfr,
        status: 503,
        message: `E_HTTP_STATUS: ${ecfr} answered 503 after 4 attempts; check the URL or run again later.`,
      },
    });
    expect(transport.sent).toHaveLength(4);
  });

  it('spaces a retry by the bucket even when the server asks for no wait', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(429, '', '0'), response(200)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    expect((await client.get({ url: sec, accept: 'a' })).ok).toBe(true);
    expect(transport.sent.map((s) => s.at)).toEqual([0, 200]);
  });

  it('shares one bucket across every sec.gov host', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200), response(200), response(200)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    await client.get({ url: sec, accept: 'a' });
    await client.get({ url: 'https://www.sec.gov/files/company_tickers.json', accept: 'a' });
    await client.get({ url: 'https://SEC.GOV/x', accept: 'a' });
    expect(transport.sent.map((s) => s.at)).toEqual([0, 200, 400]);
  });

  it('keeps a bucket per host for hosts no rate entry covers', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(200), response(200), response(200)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer, rates: [] });
    await client.get({ url: 'https://a.example.test/x', accept: 'a' });
    await client.get({ url: 'https://b.example.test/x', accept: 'a' });
    await client.get({ url: 'https://a.example.test/y', accept: 'a' });
    expect(transport.sent.map((s) => s.at)).toEqual([0, 0, 1000]);
  });

  it('does not retry a 404', async () => {
    const timer = fakeTimer();
    const transport = scripted([response(404)], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    const result = await client.get({ url: ecfr, accept: 'a' });
    expect(result.ok ? undefined : result.error.message).toMatch(/answered 404 after 1 attempt;/);
    expect(transport.sent).toHaveLength(1);
  });

  it('passes the body cap and timeout to the transport and reports a body over the cap', async () => {
    const timer = fakeTimer();
    const transport = scripted([{ kind: 'too_large' }], timer);
    const client = createHttpClient({
      userAgent: 'ua',
      transport,
      timer,
      maxBodyBytes: 10,
      timeoutMs: 5,
    });
    const result = await client.get({ url: ecfr, accept: 'a' });
    expect(transport.sent[0]?.request).toMatchObject({ maxBodyBytes: 10, timeoutMs: 5 });
    expect(result.ok ? undefined : result.error.code).toBe('E_HTTP_TOO_LARGE');
  });

  it('reports a failure below HTTP as E_HTTP_NETWORK with its reason, without retrying', async () => {
    const timer = fakeTimer();
    const transport = scripted([{ kind: 'network', reason: 'connection refused' }], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    const result = await client.get({ url: ecfr, accept: 'a' });
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'E_HTTP_NETWORK',
        url: ecfr,
        status: null,
        message: `E_HTTP_NETWORK: ${ecfr}: connection refused; check the connection and run again.`,
      },
    });
  });

  it('reports a string that is not a URL without sending it', async () => {
    const timer = fakeTimer();
    const transport = scripted([], timer);
    const client = createHttpClient({ userAgent: 'ua', transport, timer });
    const result = await client.get({ url: 'not a url', accept: 'a' });
    expect(result.ok ? undefined : result.error.code).toBe('E_HTTP_NETWORK');
    expect(transport.sent).toHaveLength(0);
  });
});

describe('systemTimer', () => {
  it('reads a monotonic clock and sleeps on a timer', async () => {
    const before = systemTimer.monotonicMs();
    await systemTimer.sleep(5);
    expect(systemTimer.monotonicMs()).toBeGreaterThanOrEqual(before);
  });
});

describe('identity from the environment', () => {
  it('reads HABITAT_USER_AGENT trimmed, and treats blank as unset', () => {
    expect(userAgentFrom({ HABITAT_USER_AGENT: ' habitat/0.1 a@b.c ' })).toBe('habitat/0.1 a@b.c');
    expect(userAgentFrom({ HABITAT_USER_AGENT: '  ' })).toBeUndefined();
    expect(userAgentFrom({})).toBeUndefined();
  });

  it('treats every sec.gov host, and only those, as SEC', () => {
    expect(isSecHost('data.sec.gov')).toBe(true);
    expect(isSecHost('www.sec.gov')).toBe(true);
    expect(isSecHost('www.ecfr.gov')).toBe(false);
  });
});
