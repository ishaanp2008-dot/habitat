import type { HabitatError } from '../contracts/errors.ts';
import type { Sha256Hex } from '../contracts/ids.ts';
import type {
  BlobStore,
  HttpClient,
  HttpError,
  HttpResponse,
  PlanItem,
  SourceAdapter,
} from '../contracts/source.ts';
import { fixedClock, type Clock } from '../core/clock.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { err, ok, type Result } from '../core/result.ts';
import { passage, passageDraft } from '../store/testing.ts';
import { blobName } from './blobs.ts';
import type { ReplayLog } from './replay.ts';

// Test support for the pipeline: a synthetic source in which a list file names sections and each
// section file holds one line of made-up text, plus in-memory blobs, logs and HTTP.

/** What the synthetic source parses a file to. */
export type SyntheticParsed =
  | { readonly kind: 'list'; readonly names: string[] }
  | { readonly kind: 'text'; readonly text: string };

/** The synthetic list file. */
export const listUrl = 'https://list.test/sections.json';

/** The synthetic file of one section. */
export const sectionUrl = (name: string): string => `https://list.test/section/${name}.json`;

/** UTF-8 bytes of `text`. */
export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** What the synthetic adapter was asked to do. */
export interface AdapterCalls {
  plans: number;
  normalized: { unit: string; items: string[] }[];
}

/**
 * The synthetic source as an adapter (id `ecfr`, normalizer version 1). Each section unit
 * normalizes to one passage per text it was handed. `fail` names a URL whose parse fails with
 * `E_SOURCE_SHAPE` or a unit whose normalization fails with `E_ECFR_INCOMPLETE_CHAIN`.
 */
export function syntheticAdapter(
  calls: AdapterCalls,
  fail?: { parse?: string; normalize?: string },
): SourceAdapter<null, SyntheticParsed> {
  return {
    id: 'ecfr',
    normalizerVersion: 1,
    plan: (_config, fetched) => {
      calls.plans += 1;
      const items: PlanItem[] = [{ url: listUrl, cursor: '-', unit: null }];
      for (const f of fetched) {
        if (f.parsed.kind === 'list') {
          items.push(
            ...f.parsed.names.map((name) => ({ url: sectionUrl(name), cursor: 'v1', unit: name })),
          );
        }
      }
      return items;
    },
    parse: (item, bytes): Result<SyntheticParsed, HabitatError> => {
      if (item.url === fail?.parse) {
        return err({
          code: 'E_SOURCE_SHAPE',
          message: `E_SOURCE_SHAPE: ${item.url}: $.x is missing`,
        });
      }
      return ok(
        item.unit === null
          ? { kind: 'list', names: JSON.parse(decode(bytes)) as string[] }
          : { kind: 'text', text: decode(bytes) },
      );
    },
    normalize: (unit, fetched) => {
      calls.normalized.push({ unit, items: fetched.map((f) => f.item.url) });
      if (unit === fail?.normalize) {
        return err({
          code: 'E_ECFR_INCOMPLETE_CHAIN',
          message: `E_ECFR_INCOMPLETE_CHAIN: ${unit}`,
        });
      }
      const text = fetched.flatMap((f) => (f.parsed.kind === 'text' ? [f.parsed.text] : []));
      return ok({
        drafts: text.map((t) =>
          passageDraft(passage(`99 CFR ${unit}`, '2020-01-01', '2020-01-02', t)),
        ),
        labels: [],
        chunks: [],
      });
    },
  };
}

/** A blob store in memory; `held` can be altered to simulate a damaged cache. */
export class MemoryBlobs implements BlobStore {
  readonly held = new Map<Sha256Hex, Uint8Array>();

  /** Stores `bytes` under their sha256. */
  put(bytes: Uint8Array): Sha256Hex {
    const name = blobName(bytes);
    this.held.set(name, bytes);
    return name;
  }

  /** The bytes held under `name`. */
  get(name: Sha256Hex): Uint8Array | undefined {
    return this.held.get(name);
  }
}

/** A replay log named `the test log` that answers each URL (any cursor) with the text given. */
export function memoryLog(
  files: Readonly<Record<string, string>>,
): ReplayLog & { blobs: MemoryBlobs } {
  const blobs = new MemoryBlobs();
  const byUrl = new Map(Object.entries(files).map(([url, text]) => [url, blobs.put(encode(text))]));
  return { name: 'the test log', blobs, lookup: (item) => byUrl.get(item.url) };
}

/** The synthetic source's files: a list naming two sections, and both sections. */
export const syntheticFiles: Readonly<Record<string, string>> = {
  [listUrl]: '["a.1","b.2"]',
  [sectionUrl('a.1')]: 'Text of a.1.',
  [sectionUrl('b.2')]: 'Text of b.2.',
};

/** The clock every pipeline test reads. */
export const testClock: Clock = fixedClock('2026-12-01T12:00:00.000Z' as IsoTimestamp);

/**
 * An HTTP client that answers from `bodies`. A URL given status 0 fails below HTTP; any other
 * status but 200, or a URL with no body (404), fails with `E_HTTP_STATUS`. Requests are recorded.
 */
export function fakeHttp(
  bodies: Readonly<Record<string, string>>,
  statuses: Readonly<Record<string, number>> = {},
): HttpClient & { readonly requested: { url: string; accept: string }[] } {
  const requested: { url: string; accept: string }[] = [];
  return {
    requested,
    get: (request): Promise<Result<HttpResponse, HttpError>> => {
      requested.push(request);
      const status = statuses[request.url] ?? 200;
      const body = bodies[request.url];
      if (status === 0) {
        return Promise.resolve(
          err({
            code: 'E_HTTP_NETWORK',
            url: request.url,
            status: null,
            message: 'E_HTTP_NETWORK: down',
          }),
        );
      }
      if (status !== 200 || body === undefined) {
        const failed = body === undefined ? 404 : status;
        return Promise.resolve(
          err({
            code: 'E_HTTP_STATUS',
            url: request.url,
            status: failed,
            message: `E_HTTP_STATUS: ${String(failed)}`,
          }),
        );
      }
      return Promise.resolve(
        ok({ url: request.url, status: 200, contentType: null, body: encode(body) }),
      );
    },
  };
}
