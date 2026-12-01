import type { Result } from '../core/result.ts';
import type { HabitatError } from './errors.ts';
import type { IsoDate, Sha256Hex, SourceId } from './ids.ts';
import type { Draft } from './records.ts';
import type { ChunkDraft, EntityLabels } from './store.ts';

/**
 * One thing to fetch. `(url, cursor)` names it in the fetch log: the cursor tells two fetches of
 * one URL apart when the source reissues it (the eCFR's `{amendment date}@{issue date}`), and is
 * `-` when the URL alone is enough. `unit` is the normalization unit the bytes belong to (a CIK, a
 * section citation), or null for a list that only drives planning.
 */
export interface PlanItem {
  readonly url: string;
  readonly cursor: string;
  readonly unit: string | null;
}

/** A plan item that was fetched and parsed, with the hash of the bytes it was parsed from. */
export interface Fetched<Parsed> {
  readonly item: PlanItem;
  readonly blob: Sha256Hex;
  readonly parsed: Parsed;
}

/** Everything one unit normalizes to, ready to commit. */
export interface NormalizedUnit {
  readonly drafts: readonly Draft[];
  readonly labels: readonly EntityLabels[];
  readonly chunks: readonly ChunkDraft[];
}

/**
 * A data source as three pure steps around the fetch. None of them does I/O or reads a clock; the
 * pipeline fetches, logs and commits.
 */
export interface SourceAdapter<Config, Parsed> {
  readonly id: SourceId;
  /** Bumped whenever the same bytes would normalize to different records. */
  readonly normalizerVersion: number;
  /**
   * Every item wanted, given what has been fetched so far. The pipeline fetches the items not yet
   * fetched and calls again until no new item appears: lists first, then what the lists name.
   */
  plan(config: Config, fetched: readonly Fetched<Parsed>[]): readonly PlanItem[];
  /** Bytes to the source's typed shape. An unknown shape fails with `E_SOURCE_SHAPE` and the path that failed. */
  parse(item: PlanItem, bytes: Uint8Array): Result<Parsed, HabitatError>;
  /**
   * The records of one unit from every fetched item of that unit, plus every list item (unit
   * null). Given the same items in any order it returns the same output.
   */
  normalize(
    unit: string,
    fetched: readonly Fetched<Parsed>[],
  ): Result<NormalizedUnit, HabitatError>;
}

/** A GET request; `accept` is sent as the Accept header. */
export interface HttpRequest {
  readonly url: string;
  readonly accept: string;
}

/** A response with its body decompressed. `url` is the final URL after redirects. */
export interface HttpResponse {
  readonly url: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Uint8Array;
}

/** Why a request failed. `status` is set for `E_HTTP_STATUS` and null otherwise. */
export interface HttpError extends HabitatError {
  readonly code: 'E_HTTP_STATUS' | 'E_HTTP_TOO_LARGE' | 'E_HTTP_NETWORK' | 'E_SEC_UA';
  readonly url: string;
  readonly status: number | null;
}

/**
 * The only way Habitat reaches the network. Implementations keep a per-host request rate, send the
 * configured client identity, back off on 429 and 5xx honouring `Retry-After`, and cap the
 * decompressed body at 32 MB.
 */
export interface HttpClient {
  get(request: HttpRequest): Promise<Result<HttpResponse, HttpError>>;
}

/** Content-addressed storage for fetched bytes: a blob's name is the sha256 of its bytes. */
export interface BlobStore {
  /** Stores `bytes` and returns their hash. Storing the same bytes twice is a no-op. */
  put(bytes: Uint8Array): Sha256Hex;
  /** The bytes stored under `sha256`, or undefined when none are. */
  get(sha256: Sha256Hex): Uint8Array | undefined;
}

/**
 * One committed fixture file in `test/fixtures/MANIFEST.json`, which offline replay uses as its
 * fetch log. `sourceSha256` is the file as fetched; `sha256` is the cut file stored under
 * `test/fixtures/blobs/<sha256>`.
 */
export interface FixtureEntry {
  readonly url: string;
  readonly cursor: string;
  readonly fetchedOn: IsoDate;
  readonly sourceSha256: Sha256Hex;
  readonly sha256: Sha256Hex;
  readonly cutterVersion: number;
}
