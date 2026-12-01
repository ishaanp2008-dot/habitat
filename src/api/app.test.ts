import { describe, expect, it } from 'vitest';
import { ANSWER_FORMAT } from '../contracts/envelope.ts';
import { ErrorCode } from '../contracts/errors.ts';
import { createApp, PINNED_CACHE_CONTROL, UNPINNED_CACHE_CONTROL, type AppOptions } from './app.ts';
import { canonicalQuery, entityTag } from './etag.ts';
import { MAX_QUERY_STRING_CHARS } from './params.ts';
import { PROBLEM_TYPE, SECURITY_HEADERS } from './responses.ts';
import { cannedEnvelope, cannedStatus, FAKE_SNAPSHOT, FakeService } from './testing.ts';

function setup(options: AppOptions = {}) {
  const service = new FakeService();
  const app = createApp(service, options);
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    app.request(path, { method, headers });
  return { service, app, get };
}

async function problemOf(response: Response) {
  expect(response.headers.get('content-type')).toBe(PROBLEM_TYPE);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return (await response.json()) as { status: number; code: string; detail: string };
}

describe('answer routes', () => {
  it('facts reads repeated list parameters into one call and returns the serialized envelope', async () => {
    const { service, get } = setup();
    const response = await get(
      '/v1/facts?entities=AAPL&entities=MSFT&metrics=revenue&periods=FY2023&hindsight=true',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.text()).toBe(JSON.stringify(cannedEnvelope()));
    expect(service.calls).toEqual([
      {
        method: 'facts',
        input: {
          entities: ['AAPL', 'MSFT'],
          metrics: ['revenue'],
          periods: ['FY2023'],
          known: 'latest',
          hindsight: true,
          max_tokens: 2000,
        },
      },
    ]);
  });

  it('search takes its text as q and k as a number', async () => {
    const { service, get } = setup();
    const response = await get('/v1/search?q=ability+to+repay&k=5&valid=2024-01-01');
    expect(response.status).toBe(200);
    expect(service.calls).toEqual([
      {
        method: 'search',
        input: {
          query: 'ability to repay',
          k: 5,
          valid: '2024-01-01',
          known: 'latest',
          max_tokens: 2000,
        },
      },
    ]);
  });

  it('passages calls passage with the citation', async () => {
    const { service, get } = setup();
    const response = await get('/v1/passages?citation=12+CFR+1026.43&known=2024-01-01');
    expect(response.status).toBe(200);
    expect(service.calls).toEqual([
      {
        method: 'passage',
        input: { citation: '12 CFR 1026.43', known: '2024-01-01', max_tokens: 2000 },
      },
    ]);
  });

  it('history calls history with the period group and page size', async () => {
    const { service, get } = setup();
    const response = await get('/v1/history?entity=AAPL&metric=revenue&period=FY2023&limit=20');
    expect(response.status).toBe(200);
    expect(service.calls).toEqual([
      {
        method: 'history',
        input: { entity: 'AAPL', metric: 'revenue', period: 'FY2023', known: 'latest', limit: 20 },
      },
    ]);
  });

  it('the body is written by the injected serializer', async () => {
    const { get } = setup({
      serializeEnvelope: (envelope) => `envelope ${envelope.snapshot}`,
      serializeStatus: (status) => `status ${String(status.format)}`,
    });
    expect(await (await get('/v1/passages?citation=12+CFR+1026.43')).text()).toBe(
      `envelope ${FAKE_SNAPSHOT}`,
    );
    expect(await (await get('/v1/status')).text()).toBe(`status ${String(ANSWER_FORMAT)}`);
  });
});

describe('status and health', () => {
  it('status returns the status answer and is never cached', async () => {
    const { get } = setup();
    const response = await get('/v1/status');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();
    expect(await response.text()).toBe(JSON.stringify(cannedStatus()));
  });

  it('status pinned to the served snapshot by its short id answers', async () => {
    const { get } = setup();
    expect((await get(`/v1/status?snapshot=${FAKE_SNAPSHOT.slice(0, 12)}`)).status).toBe(200);
  });

  it('status refuses an unknown parameter', async () => {
    const { service, get } = setup();
    const response = await get('/v1/status?verbose=1');
    expect(response.status).toBe(400);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_BAD_INPUT);
    expect(service.calls).toEqual([]);
  });

  it('a status store failure is 500 E_STORE', async () => {
    const { service, get } = setup();
    service.failure = { code: ErrorCode.E_STORE, message: 'disk I/O error' };
    const response = await get('/v1/status');
    expect(response.status).toBe(500);
    expect((await problemOf(response)).detail).toBe('E_STORE: the snapshot could not be read');
  });

  it('status pinned to another snapshot is E_SNAPSHOT_NOT_FOUND', async () => {
    const { get } = setup();
    const response = await get(`/v1/status?snapshot=${'c'.repeat(12)}`);
    expect(response.status).toBe(404);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_SNAPSHOT_NOT_FOUND);
  });

  it('healthz answers without calling the service', async () => {
    const { service, get } = setup();
    const response = await get('/healthz');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(service.calls).toEqual([]);
  });
});

describe('hard caps are E_CAP_EXCEEDED with status 400', () => {
  const metrics = Array.from({ length: 67 }, (_, i) => `metrics=m${String(i)}`).join('&');
  it.each([
    ['k over 50', '/v1/search?q=x&k=51'],
    ['max_tokens over 8000', '/v1/search?q=x&max_tokens=8001'],
    ['a query over 512 characters', `/v1/search?q=${'a'.repeat(513)}`],
    [
      'facts over 200 cells',
      `/v1/facts?entities=A&entities=B&entities=C&${metrics}&periods=FY2023`,
    ],
    ['a history page over 200', '/v1/history?citation=12+CFR+1026.43&limit=201'],
  ])('%s', async (_name, path) => {
    const { service, get } = setup();
    const response = await get(path);
    expect(response.status).toBe(400);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_CAP_EXCEEDED);
    expect(service.calls).toEqual([]);
  });

  it('an oversized query string is refused before it is parsed', async () => {
    const { service, get } = setup();
    // An unknown parameter would be E_BAD_INPUT if the query were parsed first.
    const response = await get(`/v1/search?unknown=${'a'.repeat(MAX_QUERY_STRING_CHARS)}`);
    expect(response.status).toBe(400);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_CAP_EXCEEDED);
    expect(service.calls).toEqual([]);
  });

  it('a query string at the limit is parsed', async () => {
    const { get } = setup();
    const query = `unknown=${'a'.repeat(MAX_QUERY_STRING_CHARS - 'unknown='.length)}`;
    const response = await get(`/v1/search?${query}`);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_BAD_INPUT);
  });
});

describe('bad input is E_BAD_INPUT with status 400', () => {
  it.each([
    ['an unknown parameter', '/v1/search?q=x&query=y'],
    ['a repeated single parameter', '/v1/search?q=x&k=1&k=2'],
    ['a number that is not digits', '/v1/search?q=x&k=1e1'],
    ['a boolean that is not true or false', '/v1/facts?entities=A&metrics=b&periods=c&hindsight=1'],
    ['a date that does not exist', '/v1/passages?citation=x&valid=2023-02-29'],
    ['both citation and id', `/v1/passages?citation=x&id=${'0'.repeat(64)}`],
    ['a missing required parameter', '/v1/search'],
  ])('%s', async (_name, path) => {
    const { service, get } = setup();
    const response = await get(path);
    expect(response.status).toBe(400);
    const body = await problemOf(response);
    expect(body.code).toBe(ErrorCode.E_BAD_INPUT);
    expect(body.detail.startsWith('E_BAD_INPUT: ')).toBe(true);
    expect(service.calls).toEqual([]);
  });
});

describe('service errors', () => {
  it('a 4xx code keeps the service message', async () => {
    const { service, get } = setup();
    service.failure = { code: ErrorCode.E_NO_SUCH_RECORD, message: 'no record has that id' };
    const response = await get(`/v1/passages?id=${'0'.repeat(64)}`);
    expect(response.status).toBe(404);
    expect((await problemOf(response)).detail).toBe('E_NO_SUCH_RECORD: no record has that id');
  });

  it('a store failure is 500 E_STORE and its message does not reach the client', async () => {
    const { service, get } = setup();
    service.failure = { code: ErrorCode.E_STORE, message: 'SQLITE_CORRUPT in C:\\data\\x.habitat' };
    const response = await get('/v1/search?q=x');
    expect(response.status).toBe(500);
    const text = await response.clone().text();
    expect(text).not.toContain('SQLITE');
    expect(text).not.toContain('x.habitat');
    expect((await problemOf(response)).code).toBe(ErrorCode.E_STORE);
  });

  it('a thrown error is reported to onError and the client sees no message or stack', async () => {
    const seen: unknown[] = [];
    const { service, get } = setup({ onError: (error) => seen.push(error) });
    const boom = new Error('secret detail');
    service.throws = boom;
    for (const path of ['/v1/facts?entities=A&metrics=b&periods=c', '/v1/search?q=x']) {
      const response = await get(path);
      expect(response.status).toBe(500);
      const text = await response.clone().text();
      expect(text).not.toContain('secret detail');
      expect(text).not.toContain('at ');
      const body = await problemOf(response);
      expect(body.code).toBe(ErrorCode.E_STORE);
      // A bug in the server is not a snapshot read failure, so the detail must not say it is.
      expect(body.detail).toBe('E_STORE: the server could not answer this request');
    }
    expect(seen).toEqual([boom, boom]);
  });
});

describe('caching', () => {
  const path = '/v1/facts?entities=AAPL&metrics=revenue&periods=FY2023';

  it('the ETag is the tag of the snapshot, route, canonical query and format', async () => {
    const { get } = setup();
    const response = await get(path);
    const query = canonicalQuery({
      entities: ['AAPL'],
      metrics: ['revenue'],
      periods: ['FY2023'],
      known: 'latest',
      hindsight: false,
      max_tokens: 2000,
    });
    expect(response.headers.get('etag')).toBe(
      entityTag(FAKE_SNAPSHOT, '/v1/facts', query, ANSWER_FORMAT),
    );
  });

  it('parameter order and explicit defaults do not change the ETag; a different value does', async () => {
    const { get } = setup();
    const tagOf = async (p: string) => (await get(p)).headers.get('etag');
    const base = await tagOf(path);
    expect(await tagOf('/v1/facts?periods=FY2023&known=latest&metrics=revenue&entities=AAPL')).toBe(
      base,
    );
    expect(await tagOf('/v1/facts?entities=AAPL&metrics=revenue&periods=FY2022')).not.toBe(base);
  });

  it('the ETag changes with the snapshot served', async () => {
    const { service, get } = setup();
    const before = (await get(path)).headers.get('etag');
    service.snapshot = cannedEnvelope('cd'.repeat(32) as typeof FAKE_SNAPSHOT).snapshot;
    expect((await get(path)).headers.get('etag')).not.toBe(before);
  });

  it('the search ETag depends on the retrieval mode', async () => {
    const lexical = setup().get('/v1/search?q=x');
    const fused = setup({ retrieval: { mode: 'fused', vectorId: '0123456789ab' } }).get(
      '/v1/search?q=x',
    );
    expect((await lexical).headers.get('etag')).not.toBe((await fused).headers.get('etag'));
  });

  it('If-None-Match with the current tag is 304 with no body', async () => {
    const { get } = setup();
    const tag = (await get(path)).headers.get('etag') ?? '';
    for (const header of [tag, `W/${tag}`, `"other", ${tag}`, '*']) {
      const response = await get(path, { 'if-none-match': header });
      expect(response.status).toBe(304);
      expect(await response.text()).toBe('');
      expect(response.headers.get('etag')).toBe(tag);
      expect(response.headers.get('cache-control')).toBe(UNPINNED_CACHE_CONTROL);
    }
  });

  it('If-None-Match with another tag gets the full answer', async () => {
    const { get } = setup();
    const response = await get(path, { 'if-none-match': '"0123"' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify(cannedEnvelope()));
  });

  it('only a request that pins its snapshot is immutable', async () => {
    const { get } = setup();
    expect((await get(path)).headers.get('cache-control')).toBe(UNPINNED_CACHE_CONTROL);
    const pinned = await get(`${path}&snapshot=${FAKE_SNAPSHOT}`);
    expect(pinned.headers.get('cache-control')).toBe(PINNED_CACHE_CONTROL);
    const short = await get(`/v1/search?q=x&snapshot=${FAKE_SNAPSHOT.slice(0, 12)}`);
    expect(short.headers.get('cache-control')).toBe(PINNED_CACHE_CONTROL);
  });

  it('an answer pinned to a snapshot not served is 404 and never cached as immutable', async () => {
    const { get } = setup();
    for (const pin of ['c'.repeat(64), 'c'.repeat(12)]) {
      for (const route of [`${path}&snapshot=${pin}`, `/v1/search?q=x&snapshot=${pin}`]) {
        const response = await get(route);
        expect(response.status).toBe(404);
        expect(response.headers.get('etag')).toBeNull();
        const body = await problemOf(response);
        expect(body.code).toBe(ErrorCode.E_SNAPSHOT_NOT_FOUND);
        expect(body.detail).toContain(FAKE_SNAPSHOT);
      }
    }
  });

  it('errors are never cached', async () => {
    const { get } = setup();
    expect((await get('/v1/search?q=x&k=0')).headers.get('cache-control')).toBe('no-store');
  });
});

describe('reach, methods and routes', () => {
  it('a Host that is not loopback or listed is refused with 403', async () => {
    const { service, get } = setup();
    const response = await get('/v1/search?q=x', { host: 'evil.example' });
    expect(response.status).toBe(403);
    expect((await problemOf(response)).code).toBe(ErrorCode.E_BAD_INPUT);
    expect(service.calls).toEqual([]);
  });

  it('a listed Host is served', async () => {
    const { get } = setup({ allowedHosts: ['habitat:8787'] });
    expect((await get('/healthz', { host: 'habitat:8787' })).status).toBe(200);
    expect((await get('/healthz', { host: '127.0.0.1:8787' })).status).toBe(200);
  });

  it('an Origin that is not loopback or listed is refused with 403', async () => {
    const { get } = setup({ allowedOrigins: ['https://app.example'] });
    expect((await get('/healthz', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await get('/healthz', { origin: 'null' })).status).toBe(403);
    expect((await get('/healthz', { origin: 'https://app.example' })).status).toBe(200);
    expect((await get('/healthz', { origin: 'http://localhost:5173' })).status).toBe(200);
  });

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'])(
    '%s is refused with 405',
    async (method) => {
      const { service, get } = setup();
      const response = await get('/v1/search?q=x', {}, method);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
      expect((await problemOf(response)).code).toBe(ErrorCode.E_BAD_INPUT);
      expect(service.calls).toEqual([]);
    },
  );

  it('HEAD answers with the headers of GET and no body', async () => {
    const { get } = setup();
    const head = await get('/v1/search?q=x', {}, 'HEAD');
    const full = await get('/v1/search?q=x');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('etag')).toBe(full.headers.get('etag'));
  });

  it('an unknown route is 404 problem+json', async () => {
    const { get } = setup();
    const response = await get('/v1/snapshots');
    expect(response.status).toBe(404);
    expect((await problemOf(response)).status).toBe(404);
  });

  it('every response carries the security headers', async () => {
    const { get } = setup();
    for (const path of ['/healthz', '/v1/search?q=x', '/v1/search', '/nowhere']) {
      const response = await get(path);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(response.headers.get(name)).toBe(value);
      }
    }
  });
});
