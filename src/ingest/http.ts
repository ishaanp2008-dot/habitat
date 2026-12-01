import type { HttpClient, HttpError, HttpRequest, HttpResponse } from '../contracts/source.ts';
import { err, ok, type Result } from '../core/result.ts';
import { isUnderDomain, matchRate, TokenBucket, type HostRate } from './rate-limit.ts';
import { DEFAULT_RETRY_POLICY, parseRetryAfter, retryDelay, type RetryPolicy } from './retry.ts';

/** The client identity sent when `HABITAT_USER_AGENT` is unset. SEC hosts are refused then. */
export const DEFAULT_USER_AGENT = 'habitat-dev/0.1';

/** The largest decompressed body accepted: 32 MB. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** How long one attempt may take, body included. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/** SEC hosts at 5 requests a second (its policy asks for under 10), the eCFR at 1. */
export const DEFAULT_HOST_RATES: readonly HostRate[] = [
  { host: 'sec.gov', perSecond: 5 },
  { host: 'ecfr.gov', perSecond: 1 },
];

/** The rate for any host not listed. */
export const DEFAULT_PER_SECOND = 1;

/**
 * The time sources the client waits on: a monotonic clock for spacing requests, the wall clock
 * for reading an HTTP-date `Retry-After`, and a sleep.
 */
export interface Timer {
  monotonicMs(): number;
  epochMs(): number;
  sleep(ms: number): Promise<void>;
}

/** The process's real clocks and `setTimeout`. */
export const systemTimer: Timer = {
  monotonicMs: () => performance.now(),
  epochMs: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/** One attempt as the transport sees it. */
export interface WireRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
}

/**
 * What one attempt produced: a response with its decompressed body, a body over the cap, or a
 * failure below HTTP with its reason.
 */
export type WireResult =
  | {
      readonly kind: 'response';
      readonly url: string;
      readonly status: number;
      readonly contentType: string | null;
      readonly retryAfter: string | null;
      readonly body: Uint8Array;
    }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'network'; readonly reason: string };

/** Sends one attempt. Never throws; every failure is a `WireResult`. */
export type Transport = (request: WireRequest) => Promise<WireResult>;

async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (body === null) {
    return new Uint8Array(0);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function reasonOf(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return `no complete response within ${String(timeoutMs)} ms`;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  const text =
    cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * A transport over the built-in fetch. It asks for gzip, which fetch decompresses; follows
 * redirects; aborts an attempt (body included) after `timeoutMs`; and stops reading once the
 * decompressed body passes `maxBodyBytes`. `fetchImpl` is looked up on each call when omitted.
 *
 * Redirects are followed inside fetch, with the same headers and without passing back through the
 * client: a redirect target is not spaced by its own host's bucket and not checked against the
 * SEC identity rule.
 */
export function fetchTransport(fetchImpl?: typeof fetch): Transport {
  return async (request) => {
    const send = fetchImpl ?? globalThis.fetch;
    try {
      const response = await send(request.url, {
        headers: { ...request.headers, 'accept-encoding': 'gzip' },
        redirect: 'follow',
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      const body = await readCapped(response.body, request.maxBodyBytes);
      if (body === undefined) {
        return { kind: 'too_large' };
      }
      return {
        kind: 'response',
        url: response.url === '' ? request.url : response.url,
        status: response.status,
        contentType: response.headers.get('content-type'),
        retryAfter: response.headers.get('retry-after'),
        body,
      };
    } catch (error) {
      return { kind: 'network', reason: reasonOf(error, request.timeoutMs) };
    }
  };
}

/** How a client is built. Everything but the identity, transport and timer has a default. */
export interface HttpClientOptions {
  /** `HABITAT_USER_AGENT`; when undefined the client sends `DEFAULT_USER_AGENT` and refuses SEC hosts. */
  readonly userAgent: string | undefined;
  readonly transport: Transport;
  readonly timer: Timer;
  readonly rates?: readonly HostRate[];
  readonly defaultPerSecond?: number;
  readonly retry?: RetryPolicy;
  readonly maxBodyBytes?: number;
  readonly timeoutMs?: number;
}

/** Whether `hostname` is the SEC's, whose fair-access policy asks for a contact in the User-Agent. */
export function isSecHost(hostname: string): boolean {
  return isUnderDomain(hostname, 'sec.gov');
}

/** `HABITAT_USER_AGENT` trimmed, or undefined when it is unset or blank. */
export function userAgentFrom(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env.HABITAT_USER_AGENT?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function failure(
  code: HttpError['code'],
  url: string,
  status: number | null,
  text: string,
): HttpError {
  return { code, url, status, message: `${code}: ${text}` };
}

/**
 * The SEC refusal: one line with the code and the fix.
 */
export function secUserAgentError(url: string): HttpError {
  return failure(
    'E_SEC_UA',
    url,
    null,
    'set HABITAT_USER_AGENT="habitat/0.1 you@example.com" (SEC fair-access policy)',
  );
}

/**
 * An `HttpClient` with the guarantees of the contract: requests are spaced by a token bucket
 * (retries included) shared by every host under one rate entry (all of sec.gov is one bucket) and
 * kept per host otherwise, every request carries the configured User-Agent, a 429 or 5xx
 * is retried after the server's `Retry-After` or a doubling backoff, a body over the cap fails
 * with `E_HTTP_TOO_LARGE`, and any non-2xx status left after the retries fails with
 * `E_HTTP_STATUS` and that status. An SEC host is refused with `E_SEC_UA`, before anything is
 * sent, while no User-Agent is configured.
 */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  const rates = options.rates ?? DEFAULT_HOST_RATES;
  const fallback = options.defaultPerSecond ?? DEFAULT_PER_SECOND;
  const policy = options.retry ?? DEFAULT_RETRY_POLICY;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const buckets = new Map<string, TokenBucket>();

  // A listed host and every host under it share one bucket: the SEC's limit is per client across
  // all of sec.gov, so data.sec.gov and www.sec.gov must not each get the full rate.
  const bucketFor = (hostname: string): TokenBucket => {
    const rate = matchRate(hostname, rates);
    const key = rate === undefined ? hostname.toLowerCase() : `.${rate.host.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = new TokenBucket(rate?.perSecond ?? fallback);
      buckets.set(key, bucket);
    }
    return bucket;
  };

  const get = async (request: HttpRequest): Promise<Result<HttpResponse, HttpError>> => {
    let hostname: string;
    try {
      hostname = new URL(request.url).hostname;
    } catch {
      return err(failure('E_HTTP_NETWORK', request.url, null, `${request.url} is not a URL.`));
    }
    if (options.userAgent === undefined && isSecHost(hostname)) {
      return err(secUserAgentError(request.url));
    }
    const bucket = bucketFor(hostname);
    const headers = { 'user-agent': userAgent, accept: request.accept };
    for (let attempt = 1; ; attempt += 1) {
      const wait = bucket.take(options.timer.monotonicMs());
      if (wait > 0) {
        await options.timer.sleep(wait);
      }
      const result = await options.transport({
        url: request.url,
        headers,
        timeoutMs,
        maxBodyBytes,
      });
      switch (result.kind) {
        case 'too_large':
          return err(
            failure(
              'E_HTTP_TOO_LARGE',
              request.url,
              null,
              `${request.url} sent more than ${String(maxBodyBytes)} bytes; the source changed shape, so check the URL.`,
            ),
          );
        case 'network':
          return err(
            failure(
              'E_HTTP_NETWORK',
              request.url,
              null,
              `${request.url}: ${result.reason}; check the connection and run again.`,
            ),
          );
        case 'response': {
          if (result.status >= 200 && result.status <= 299) {
            return ok({
              url: result.url,
              status: result.status,
              contentType: result.contentType,
              body: result.body,
            });
          }
          const retryAfter = parseRetryAfter(result.retryAfter, options.timer.epochMs());
          const delay = retryDelay(policy, attempt, result.status, retryAfter);
          if (delay === null) {
            const tries = attempt === 1 ? '1 attempt' : `${String(attempt)} attempts`;
            return err(
              failure(
                'E_HTTP_STATUS',
                request.url,
                result.status,
                `${request.url} answered ${String(result.status)} after ${tries}; check the URL or run again later.`,
              ),
            );
          }
          await options.timer.sleep(delay);
        }
      }
    }
  };

  return { get };
}

/** The production client: fetch, the real clocks and the identity from `env`. */
export function httpClientFromEnv(env: Readonly<Record<string, string | undefined>>): HttpClient {
  return createHttpClient({
    userAgent: userAgentFrom(env),
    transport: fetchTransport(),
    timer: systemTimer,
  });
}
