import { Hono, type Context } from 'hono';
import { ANSWER_FORMAT, type Envelope, type StatusAnswer } from '../contracts/envelope.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import {
  factsInput,
  historyInput,
  passageInput,
  searchInput,
  statusInput,
} from '../contracts/tools.ts';
import { andThen, type Result } from '../core/result.ts';
import { canonicalQuery, entityTag, ifNoneMatchHas, type QueryValue } from './etag.ts';
import { checkReach, type ReachPolicy } from './guard.ts';
import {
  FACTS_PARAMS,
  HISTORY_PARAMS,
  MAX_QUERY_STRING_CHARS,
  PASSAGE_PARAMS,
  readParams,
  SEARCH_PARAMS,
  STATUS_PARAMS,
  validate,
  type ParamTable,
} from './params.ts';
import {
  internalProblemResponse,
  NO_STORE,
  problemResponse,
  SECURITY_HEADERS,
} from './responses.ts';

/**
 * `Cache-Control` of a 200 answer to a request that pins its snapshot. The bytes stay the same
 * while the code that renders them does; a change that alters an answer has to raise
 * `ANSWER_FORMAT`.
 */
export const PINNED_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** `Cache-Control` of a 200 answer that reads whichever snapshot the server serves. */
export const UNPINNED_CACHE_CONTROL = 'max-age=60, stale-while-revalidate=300';

/**
 * How search ranks, which is part of the search ETag: a server with the dense runtime and one
 * without never share a tag.
 */
export type Retrieval =
  { readonly mode: 'lexical' } | { readonly mode: 'fused'; readonly vectorId: string };

/** Options of `createApp`. Every field has a default. */
export interface AppOptions {
  /** Writes an envelope as the response body. Default `JSON.stringify`. */
  readonly serializeEnvelope?: (envelope: Envelope) => string;
  /** Writes the status answer as the response body. Default `JSON.stringify`. */
  readonly serializeStatus?: (status: StatusAnswer) => string;
  /** `Host` values served besides the loopback names, such as `habitat:8787`. */
  readonly allowedHosts?: readonly string[];
  /** `Origin` values allowed besides loopback origins. */
  readonly allowedOrigins?: readonly string[];
  /** The retrieval mode of the service's search. Default lexical. */
  readonly retrieval?: Retrieval;
  /** Called with anything a handler throws. The client sees only a 500 with a fixed message. */
  readonly onError?: (error: unknown) => void;
  /** Whether the server also serves MCP at `/mcp`, which the 404 message then names. Default false. */
  readonly mcp?: boolean;
}

const JSON_TYPE = 'application/json; charset=utf-8';

const badMethod: HabitatError = {
  code: ErrorCode.E_BAD_INPUT,
  message: 'this server is read-only; use GET or HEAD',
};

const ROUTES = '/v1/facts, /v1/search, /v1/passages, /v1/history, /v1/status';

function notFound(mcp: boolean): HabitatError {
  return {
    code: ErrorCode.E_BAD_INPUT,
    message: mcp
      ? `no such route; the routes are ${ROUTES}, /healthz and /mcp (MCP over Streamable HTTP, POST)`
      : `no such route; the routes are ${ROUTES} and /healthz`,
  };
}

// The service opens one snapshot and the contract does not make it check a pin, so every route
// refuses a pin that is not a prefix of the id it answered from. Without this, a pinned URL could
// be cached as immutable with another snapshot's bytes.
function pinRefused(pin: string | undefined, served: string): HabitatError | null {
  return pin === undefined || served.startsWith(pin)
    ? null
    : {
        code: ErrorCode.E_SNAPSHOT_NOT_FOUND,
        message: `snapshot ${pin} is not served here; this server serves ${served}`,
      };
}

function rawQuery(url: string): string {
  const start = url.indexOf('?');
  return start === -1 ? '' : url.slice(start + 1);
}

function respond(body: string | null, status: number, headers: Record<string, string>): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...headers } });
}

/**
 * The HTTP API over one answer service: `GET` (and `HEAD`) `/v1/facts`, `/v1/search`,
 * `/v1/passages`, `/v1/history`, `/v1/status` and `/healthz`.
 *
 * Every answer route reads its query string through a fixed parameter table, validates it with the
 * tool's schema from `contracts/tools.ts`, calls one service method and writes the result with the
 * injected serializer, so the HTTP body and the MCP structured content can be the same bytes.
 *
 * Before any route runs, a request is refused when its method is not `GET` or `HEAD` (405), its
 * `Host` or `Origin` is not allowed (403) or its query string is longer than
 * `MAX_QUERY_STRING_CHARS` (400, `E_CAP_EXCEEDED`). Errors are `application/problem+json` with a
 * stable code, and a 5xx never carries the cause's text.
 *
 * A 200 answer carries a strong `ETag` over (snapshot id, route, canonical query, answer format);
 * `If-None-Match` with that tag gets a 304. Status and health are never cached. A request whose
 * `snapshot` is not a prefix of the id the service answered from is 404 `E_SNAPSHOT_NOT_FOUND`,
 * so a pinned, immutable answer is always the pinned snapshot's.
 */
export function createApp(service: AnswerService, options: AppOptions = {}): Hono {
  const serializeEnvelope = options.serializeEnvelope ?? JSON.stringify;
  const serializeStatus = options.serializeStatus ?? JSON.stringify;
  const retrieval = options.retrieval ?? { mode: 'lexical' };
  const onError = options.onError ?? (() => undefined);
  const policy: ReachPolicy = {
    allowedHosts: options.allowedHosts ?? [],
    allowedOrigins: options.allowedOrigins ?? [],
    port: null,
  };
  const searchExtra: Record<string, string> =
    retrieval.mode === 'fused'
      ? { retrieval: 'fused', vector: retrieval.vectorId }
      : { retrieval: 'lexical' };

  const app = new Hono();

  app.use('*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return problemResponse(badMethod, 405, { allow: 'GET, HEAD' });
    }
    const reach = checkReach(
      { host: c.req.header('host') ?? new URL(c.req.url).host, origin: c.req.header('origin') },
      policy,
    );
    if (reach !== null) {
      return problemResponse(reach, 403);
    }
    const query = rawQuery(c.req.url);
    if (query.length > MAX_QUERY_STRING_CHARS) {
      return problemResponse({
        code: ErrorCode.E_CAP_EXCEEDED,
        message: `the query string is ${String(query.length)} characters; the limit is ${String(MAX_QUERY_STRING_CHARS)}`,
      });
    }
    await next();
    return undefined;
  });

  function input<T>(
    c: Context,
    table: ParamTable,
    check: (fields: Record<string, unknown>) => Result<T, HabitatError>,
  ): Result<T, HabitatError> {
    return andThen(readParams(rawQuery(c.req.url), table), check);
  }

  function answer(
    c: Context,
    route: string,
    query: Readonly<Record<string, QueryValue>> & { readonly snapshot?: string | undefined },
    result: Result<Envelope, HabitatError>,
  ): Response {
    if (!result.ok) {
      return problemResponse(result.error);
    }
    const refused = pinRefused(query.snapshot, result.value.snapshot);
    if (refused !== null) {
      return problemResponse(refused);
    }
    const tag = entityTag(result.value.snapshot, route, canonicalQuery(query), ANSWER_FORMAT);
    const headers = {
      etag: tag,
      'cache-control': query.snapshot === undefined ? UNPINNED_CACHE_CONTROL : PINNED_CACHE_CONTROL,
    };
    if (ifNoneMatchHas(c.req.header('if-none-match'), tag)) {
      return respond(null, 304, headers);
    }
    return respond(serializeEnvelope(result.value), 200, { ...headers, 'content-type': JSON_TYPE });
  }

  app.get('/v1/facts', (c) => {
    const parsed = input(c, FACTS_PARAMS, (fields) => validate(factsInput, fields));
    return parsed.ok
      ? answer(c, '/v1/facts', parsed.value, service.facts(parsed.value))
      : problemResponse(parsed.error);
  });

  app.get('/v1/search', async (c) => {
    const parsed = input(c, SEARCH_PARAMS, (fields) => validate(searchInput, fields));
    if (!parsed.ok) {
      return problemResponse(parsed.error);
    }
    const result = await service.search(parsed.value);
    return answer(c, '/v1/search', { ...parsed.value, ...searchExtra }, result);
  });

  app.get('/v1/passages', (c) => {
    const parsed = input(c, PASSAGE_PARAMS, (fields) => validate(passageInput, fields));
    return parsed.ok
      ? answer(c, '/v1/passages', parsed.value, service.passage(parsed.value))
      : problemResponse(parsed.error);
  });

  app.get('/v1/history', (c) => {
    const parsed = input(c, HISTORY_PARAMS, (fields) => validate(historyInput, fields));
    return parsed.ok
      ? answer(c, '/v1/history', parsed.value, service.history(parsed.value))
      : problemResponse(parsed.error);
  });

  app.get('/v1/status', (c) => {
    const parsed = input(c, STATUS_PARAMS, (fields) => validate(statusInput, fields));
    if (!parsed.ok) {
      return problemResponse(parsed.error);
    }
    const result = service.status();
    if (!result.ok) {
      return problemResponse(result.error);
    }
    const refused = pinRefused(parsed.value.snapshot, result.value.snapshot);
    if (refused !== null) {
      return problemResponse(refused);
    }
    return respond(serializeStatus(result.value), 200, {
      'cache-control': NO_STORE,
      'content-type': JSON_TYPE,
    });
  });

  app.get('/healthz', () =>
    respond('{"status":"ok"}', 200, { 'cache-control': NO_STORE, 'content-type': JSON_TYPE }),
  );

  const missing = notFound(options.mcp === true);
  app.notFound(() => problemResponse(missing, 404));

  app.onError((error) => {
    onError(error);
    return internalProblemResponse();
  });

  return app;
}
