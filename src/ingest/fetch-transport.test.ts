import { describe, expect, it } from 'vitest';
import { fetchTransport, type WireRequest } from './http.ts';

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

const wire: WireRequest = {
  url: 'https://www.ecfr.gov/x',
  headers: { 'user-agent': 'ua', accept: 'application/json' },
  timeoutMs: 1000,
  maxBodyBytes: 8,
};

describe('fetchTransport', () => {
  it('asks for gzip, follows redirects and returns status, type, Retry-After and body', async () => {
    const seen: RequestInit[] = [];
    const transport = fetchTransport((_url, init) => {
      seen.push(init ?? {});
      return Promise.resolve(
        new Response(streamOf(['abc', 'def']), {
          status: 429,
          headers: { 'content-type': 'text/plain', 'retry-after': '2' },
        }),
      );
    });
    expect(await transport(wire)).toEqual({
      kind: 'response',
      url: wire.url,
      status: 429,
      contentType: 'text/plain',
      retryAfter: '2',
      body: new TextEncoder().encode('abcdef'),
    });
    expect(seen[0]?.headers).toEqual({ ...wire.headers, 'accept-encoding': 'gzip' });
    expect(seen[0]?.redirect).toBe('follow');
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('stops reading once the body passes the cap', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(5));
      },
      cancel() {
        cancelled = true;
      },
    });
    const transport = fetchTransport(() => Promise.resolve(new Response(body)));
    expect(await transport(wire)).toEqual({ kind: 'too_large' });
    expect(cancelled).toBe(true);
  });

  it('accepts a body of exactly the cap and an empty body', async () => {
    const full = fetchTransport(() => Promise.resolve(new Response(streamOf(['12345678']))));
    const empty = fetchTransport(() => Promise.resolve(new Response(null, { status: 204 })));
    expect(await full(wire)).toMatchObject({
      kind: 'response',
      body: new TextEncoder().encode('12345678'),
    });
    expect(await empty(wire)).toMatchObject({
      kind: 'response',
      status: 204,
      body: new Uint8Array(0),
    });
  });

  it('turns a thrown fetch error into a network failure naming the cause', async () => {
    const transport = fetchTransport(() =>
      Promise.reject(
        new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND x') }),
      ),
    );
    expect(await transport(wire)).toEqual({ kind: 'network', reason: 'getaddrinfo ENOTFOUND x' });
  });

  it('turns a synchronous throw into a network failure', async () => {
    const transport = fetchTransport(() => {
      throw new Error('blocked\nhere');
    });
    expect(await transport(wire)).toEqual({ kind: 'network', reason: 'blocked here' });
  });

  it('aborts an attempt that outlives its timeout', async () => {
    const transport = fetchTransport(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    expect(await transport({ ...wire, timeoutMs: 5 })).toEqual({
      kind: 'network',
      reason: 'no complete response within 5 ms',
    });
  });

  it('uses the global fetch at call time when none is given', async () => {
    // The test setup replaces the global fetch with one that throws.
    const result = await fetchTransport()(wire);
    expect(result).toMatchObject({
      kind: 'network',
      reason: expect.stringMatching(/blocked/) as unknown,
    });
  });
});
