import type { HabitatError } from '../contracts/errors.ts';
import type { Sha256Hex, SourceId } from '../contracts/ids.ts';
import type { Draft } from '../contracts/records.ts';
import type {
  BlobStore,
  Fetched,
  HttpClient,
  PlanItem,
  SourceAdapter,
} from '../contracts/source.ts';
import type { ChunkDraft, CommitResult, EntityLabels, StoreWriter } from '../contracts/store.ts';
import type { Clock } from '../core/clock.ts';
import { err, ok, type Result } from '../core/result.ts';
import { blobName, type FetchLog } from './blobs.ts';
import type { ReplayLog } from './replay.ts';

/**
 * What fetching one plan item gave: its bytes and their hash (`reused` when they came from an
 * earlier fetch instead of a new request), or nothing because the log being replayed lacks the
 * item and missing items were allowed.
 */
export type FetchOutcome =
  | {
      readonly kind: 'fetched';
      readonly blob: Sha256Hex;
      readonly bytes: Uint8Array;
      readonly reused: boolean;
    }
  | { readonly kind: 'missing' };

/** Where the bytes of plan items come from: the network, or a log replayed offline. */
export interface ByteSource {
  /** True when a run over this source has checked the live source and may record that it did. */
  readonly online: boolean;
  fetch(item: PlanItem): Promise<Result<FetchOutcome, HabitatError>>;
}

/** An offline run needed `(url, cursor)` and the replayed log has no row for it. */
export interface OfflineMiss extends HabitatError {
  readonly code: 'E_OFFLINE_MISS';
  readonly url: string;
  readonly cursor: string;
}

function itemKey(item: PlanItem): string {
  return `${item.url}\u0000${item.cursor}`;
}

function badBlob(blob: Sha256Hex, item: PlanItem, where: string, problem: string): HabitatError {
  return {
    code: 'E_BAD_INPUT',
    message: `E_BAD_INPUT: the blob ${blob} logged for ${item.url} ${problem} in ${where}; restore it or fetch online again.`,
  };
}

// A blob store on disk throws file-system errors (a directory that cannot be written, a full disk);
// they become one-line E_STORE errors here, so the run stops before its commit and says why.
function blobFault(action: string, item: PlanItem, error: unknown): HabitatError {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    code: 'E_STORE',
    message: `E_STORE: cannot ${action} for ${item.url} (${reason}); check the data directory.`,
  };
}

function readBlob(
  blobs: BlobStore,
  blob: Sha256Hex,
  item: PlanItem,
): Result<Uint8Array | undefined, HabitatError> {
  try {
    return ok(blobs.get(blob));
  } catch (error) {
    return err(blobFault(`read the blob ${blob}`, item, error));
  }
}

function writeBlob(
  blobs: BlobStore,
  bytes: Uint8Array,
  item: PlanItem,
): Result<Sha256Hex, HabitatError> {
  try {
    return ok(blobs.put(bytes));
  } catch (error) {
    return err(blobFault('store the blob', item, error));
  }
}

function storedBytes(
  blobs: BlobStore,
  blob: Sha256Hex,
  item: PlanItem,
  where: string,
): Result<Uint8Array, HabitatError> {
  const read = readBlob(blobs, blob, item);
  if (!read.ok) {
    return read;
  }
  const bytes = read.value;
  if (bytes === undefined) {
    return err(badBlob(blob, item, where, 'is missing'));
  }
  if (blobName(bytes) !== blob) {
    return err(badBlob(blob, item, where, 'does not hash to its name'));
  }
  return ok(bytes);
}

/**
 * Replays `log`: each plan item resolves to the blob the log holds for its `(url, cursor)`. An item
 * the log lacks fails with `E_OFFLINE_MISS` naming its URL, or, with `skipMissing`, is reported as
 * missing and left out. A logged blob that is absent or does not hash to its name fails with
 * `E_BAD_INPUT`; one the blob store cannot read fails with `E_STORE`.
 */
export function replaySource(
  log: ReplayLog,
  options: { readonly skipMissing: boolean },
): ByteSource {
  return {
    online: false,
    fetch: (item) => {
      const blob = log.lookup(item);
      if (blob === undefined) {
        if (options.skipMissing) {
          return Promise.resolve(ok({ kind: 'missing' }));
        }
        const miss: OfflineMiss = {
          code: 'E_OFFLINE_MISS',
          url: item.url,
          cursor: item.cursor,
          message: `E_OFFLINE_MISS: ${item.url} (cursor ${item.cursor}) is not in ${log.name}; fetch it online first, or pass --skip-missing to leave it out.`,
        };
        return Promise.resolve(err(miss));
      }
      const bytes = storedBytes(log.blobs, blob, item, log.name);
      return Promise.resolve(
        bytes.ok ? ok({ kind: 'fetched', blob, bytes: bytes.value, reused: true }) : bytes,
      );
    },
  };
}

/** The Accept header for a plan item: XML for `.xml` documents, JSON otherwise. */
export function acceptFor(url: string): string {
  const path = url.split('?')[0] ?? url;
  return path.endsWith('.xml') ? 'application/xml' : 'application/json';
}

/**
 * Fetches over `http`. An item with a cursor other than `-` names fixed content (the eCFR's
 * `{amendment date}@{issue date}`), so its latest logged blob is reused when the store still holds
 * it and its bytes still hash to its name; otherwise, and for an item with cursor `-` (a live file,
 * always fetched again), it is requested. Every response adds a fetch-log row: a 2xx with the blob
 * kept in `blobs`, any other final status with none. A failure below HTTP adds no row, because no
 * status was received. A blob the store cannot read or write fails with `E_STORE` and adds no row.
 */
export function onlineSource(deps: {
  readonly http: HttpClient;
  readonly blobs: BlobStore;
  readonly log: FetchLog;
}): ByteSource {
  return {
    online: true,
    fetch: async (item) => {
      const logged = item.cursor === '-' ? null : (deps.log.last(item)?.blob ?? null);
      if (logged !== null) {
        const held = readBlob(deps.blobs, logged, item);
        if (!held.ok) {
          return held;
        }
        if (held.value !== undefined && blobName(held.value) === logged) {
          return ok({ kind: 'fetched', blob: logged, bytes: held.value, reused: true });
        }
      }
      const response = await deps.http.get({ url: item.url, accept: acceptFor(item.url) });
      if (!response.ok) {
        if (response.error.status !== null) {
          deps.log.record(item, response.error.status, null);
        }
        return response;
      }
      const blob = writeBlob(deps.blobs, response.value.body, item);
      if (!blob.ok) {
        return blob;
      }
      deps.log.record(item, response.value.status, blob.value);
      return ok({ kind: 'fetched', blob: blob.value, bytes: response.value.body, reused: false });
    },
  };
}

/**
 * One source to ingest: its adapter, its config and, optionally, a check over everything fetched
 * that runs before normalization and stops the run when it fails, and the source facts to record
 * in the source's state after an online run.
 */
export interface IngestRun<Config, Parsed> {
  readonly adapter: SourceAdapter<Config, Parsed>;
  readonly config: Config;
  readonly check?: (fetched: readonly Fetched<Parsed>[]) => Result<void, HabitatError>;
  /**
   * `SourceState.detail` pairs read from everything fetched. Recorded after an online run, also
   * when the check stopped it, so a refusal the check reports is kept for `snapshot build`.
   */
  readonly detail?: (fetched: readonly Fetched<Parsed>[]) => readonly (readonly [string, string])[];
}

/** What an ingest needs from outside. */
export interface IngestDeps {
  readonly source: ByteSource;
  readonly store: StoreWriter;
  /** Dates the source's `checkedAt` after an online run. */
  readonly clock: Clock;
}

/** What one ingest did. */
export interface IngestReport {
  readonly source: SourceId;
  /** Plan items in all, over every round of planning. */
  readonly planned: number;
  /** Items fetched by a new request. */
  readonly requested: number;
  /** Items answered by bytes already held (an earlier fetch, or the replayed log). */
  readonly reused: number;
  /** Items the replayed log lacked, in plan order; empty unless missing items were allowed. */
  readonly missing: readonly PlanItem[];
  /** Normalization units committed. */
  readonly units: number;
  /** The commit; its `seq` is null when nothing was new, and then no snapshot was added. */
  readonly commit: CommitResult;
}

interface Gathered<Parsed> {
  readonly fetched: Fetched<Parsed>[];
  readonly missing: PlanItem[];
  readonly planned: number;
  readonly requested: number;
}

async function gather<Config, Parsed>(
  run: IngestRun<Config, Parsed>,
  source: ByteSource,
): Promise<Result<Gathered<Parsed>, HabitatError>> {
  const fetched: Fetched<Parsed>[] = [];
  const missing: PlanItem[] = [];
  const seen = new Set<string>();
  let requested = 0;
  for (;;) {
    const fresh = run.adapter.plan(run.config, fetched).filter((item) => !seen.has(itemKey(item)));
    if (fresh.length === 0) {
      return ok({ fetched, missing, planned: seen.size, requested });
    }
    for (const item of fresh) {
      seen.add(itemKey(item));
      const outcome = await source.fetch(item);
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind === 'missing') {
        missing.push(item);
        continue;
      }
      if (!outcome.value.reused) {
        requested += 1;
      }
      const parsed = run.adapter.parse(item, outcome.value.bytes);
      if (!parsed.ok) {
        return parsed;
      }
      fetched.push({ item, blob: outcome.value.blob, parsed: parsed.value });
    }
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// After an online run, the source's state records when it was checked and the run's source facts.
// An offline run confirms nothing about the source and leaves its state alone.
function recordState<Config, Parsed>(
  run: IngestRun<Config, Parsed>,
  deps: IngestDeps,
  fetched: readonly Fetched<Parsed>[],
): void {
  if (!deps.source.online) {
    return;
  }
  deps.store.setSourceState({
    source: run.adapter.id,
    normalizerVersion: run.adapter.normalizerVersion,
    checkedAt: deps.clock.now(),
    detail: run.detail?.(fetched) ?? [],
  });
}

/**
 * Ingests one source: plans until the plan adds nothing new (fetching each new item once), parses
 * every item strictly, runs the run's check, normalizes each unit over its own items and every
 * list item (unit null), and commits all units in one batch. Any failure stops the run before the
 * commit, so a run commits everything or nothing. A commit that adds no record writes no
 * snapshot. After an online run that committed, or that the check stopped, the source's state
 * records when it was checked and the run's `detail` pairs.
 *
 * Normalization sees only the bytes this run fetched or reused: one blob per `(url, cursor)`. For a
 * live file (cursor `-`, such as companyfacts, submissions and the eCFR's titles.json) that is the
 * newest copy alone; copies logged by earlier runs are not handed to the normalizer, because the
 * store offers no read of every logged fetch of an item.
 */
export async function runIngest<Config, Parsed>(
  run: IngestRun<Config, Parsed>,
  deps: IngestDeps,
): Promise<Result<IngestReport, HabitatError>> {
  const gathered = await gather(run, deps.source);
  if (!gathered.ok) {
    return gathered;
  }
  const { fetched, missing, planned, requested } = gathered.value;
  const checked = run.check?.(fetched) ?? ok(undefined);
  if (!checked.ok) {
    recordState(run, deps, fetched);
    return checked;
  }
  const lists = fetched.filter((f) => f.item.unit === null);
  const units = [...new Set(fetched.flatMap((f) => (f.item.unit === null ? [] : [f.item.unit])))];
  units.sort(compareText);
  const drafts: Draft[] = [];
  const labels: EntityLabels[] = [];
  const chunks: ChunkDraft[] = [];
  for (const unit of units) {
    const own = fetched.filter((f) => f.item.unit === unit);
    const normalized = run.adapter.normalize(unit, [...own, ...lists]);
    if (!normalized.ok) {
      return normalized;
    }
    drafts.push(...normalized.value.drafts);
    labels.push(...normalized.value.labels);
    chunks.push(...normalized.value.chunks);
  }
  const commit = deps.store.commit({
    source: run.adapter.id,
    normalizerVersion: run.adapter.normalizerVersion,
    drafts,
    labels,
    chunks,
  });
  if (!commit.ok) {
    return commit;
  }
  recordState(run, deps, fetched);
  return ok({
    source: run.adapter.id,
    planned,
    requested,
    reused: fetched.length - requested,
    missing,
    units: units.length,
    commit: commit.value,
  });
}
