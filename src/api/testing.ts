import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { ANSWER_FORMAT, type Envelope, type StatusAnswer } from '../contracts/envelope.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { IsoDate, SnapshotId } from '../contracts/ids.ts';
import type { AnswerService } from '../contracts/service.ts';
import type { FactsInput, HistoryInput, PassageInput, SearchInput } from '../contracts/tools.ts';
import { err, ok, type Result } from '../core/result.ts';

// Helpers for the API's tests: a stand-in answer service and a loopback HTTP client. The canned
// envelopes are empty and made up; they carry no fact about any company or regulation.

/** The snapshot id every canned answer carries. */
export const FAKE_SNAPSHOT = 'ab'.repeat(32) as SnapshotId;

/** An empty envelope for `FAKE_SNAPSHOT`. */
export function cannedEnvelope(snapshot: SnapshotId = FAKE_SNAPSHOT): Envelope {
  return {
    format: ANSWER_FORMAT,
    snapshot,
    published: '2024-06-30' as IsoDate,
    known: 'latest',
    facts: [],
    passages: [],
    hits: [],
    history: [],
    notFound: [],
    nextCursor: null,
    budget: {
      estimated: true,
      maxTokens: 2000,
      usedTokens: 0,
      omittedIds: [],
      omittedCount: 0,
      truncated: false,
    },
  };
}

/** A status answer for `FAKE_SNAPSHOT`. */
export function cannedStatus(): StatusAnswer {
  return {
    format: ANSWER_FORMAT,
    snapshot: FAKE_SNAPSHOT,
    published: '2024-06-30' as IsoDate,
    sources: [],
    coverage: [],
    dense: { available: false, reason: 'not configured' },
  };
}

/** One call the fake received: the method and its validated input. */
export type FakeCall =
  | { readonly method: 'facts'; readonly input: FactsInput }
  | { readonly method: 'search'; readonly input: SearchInput }
  | { readonly method: 'passage'; readonly input: PassageInput }
  | { readonly method: 'history'; readonly input: HistoryInput }
  | { readonly method: 'status'; readonly input: null };

/**
 * An `AnswerService` that records its calls and answers every one with `cannedEnvelope()` (and
 * `cannedStatus()`), or with `failure` when it is set, or throws `throws` when that is set.
 */
export class FakeService implements AnswerService {
  readonly calls: FakeCall[] = [];
  failure: HabitatError | null = null;
  throws: Error | null = null;
  snapshot: SnapshotId = FAKE_SNAPSHOT;

  #answer<T>(call: FakeCall, value: T): Result<T, HabitatError> {
    this.calls.push(call);
    if (this.throws !== null) {
      throw this.throws;
    }
    return this.failure === null ? ok(value) : err(this.failure);
  }

  /** Records the call and answers with the canned envelope. */
  facts(input: FactsInput): Result<Envelope, HabitatError> {
    return this.#answer({ method: 'facts', input }, cannedEnvelope(this.snapshot));
  }

  /** Records the call and answers with the canned envelope. */
  search(input: SearchInput): Promise<Result<Envelope, HabitatError>> {
    return Promise.resolve().then(() =>
      this.#answer({ method: 'search', input }, cannedEnvelope(this.snapshot)),
    );
  }

  /** Records the call and answers with the canned envelope. */
  passage(input: PassageInput): Result<Envelope, HabitatError> {
    return this.#answer({ method: 'passage', input }, cannedEnvelope(this.snapshot));
  }

  /** Records the call and answers with the canned envelope. */
  history(input: HistoryInput): Result<Envelope, HabitatError> {
    return this.#answer({ method: 'history', input }, cannedEnvelope(this.snapshot));
  }

  /** Records the call and answers with the canned status. */
  status(): Result<StatusAnswer, HabitatError> {
    return this.#answer(
      { method: 'status', input: null },
      { ...cannedStatus(), snapshot: this.snapshot },
    );
  }
}

/** A response read in full by `loopbackGet`. */
export interface LoopbackReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/**
 * Sends one request to `127.0.0.1:port` through `node:http` (the test guard blocks `fetch`) and
 * reads the whole response.
 */
export function loopbackGet(
  port: number,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  method = 'GET',
): Promise<LoopbackReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}
