import type { Result } from '../core/result.ts';
import type { HabitatError, InForceRange } from './errors.ts';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  FiscalLabel,
  IsoDate,
  IsoTimestamp,
  RecordId,
  Sha256Hex,
  SnapshotId,
  SourceId,
} from './ids.ts';
import type {
  Draft,
  Manifest,
  RecordKind,
  StoredAssertion,
  StoredConcept,
  StoredCoverage,
  StoredEntity,
  StoredFiling,
  StoredPassage,
  StoredSlot,
} from './records.ts';

/** The version of `src/store/schema.sql`, stored under `schema_version` in its `meta` table. */
export const STORE_SCHEMA_VERSION = 2;

/**
 * The knowledge bound of a read. A date `K` means the end of that day: a record counts when its
 * known time (a filing's `filed`, a passage's `knownFrom`) is on or before `K`. `latest` applies no
 * bound. `as_reported` (facts only) reads the first assertion of a group.
 */
export type Known = IsoDate | 'latest' | 'as_reported';

/** The knowledge bound of a passage read. */
export type KnownDate = IsoDate | 'latest';

/**
 * How an assertion relates to the head before it, in the order a group is read. `first` is the
 * first assertion. The others are tested in this order and the first that holds applies:
 * `confirmed` (equal decimals), `rounding` (one equals the other rounded half away from zero to
 * fewer significant digits, and the one with fewer significant digits has at least two; the head
 * keeps the more precise value), `rescaled` (a ratio near 1,000, 1,000,000 or
 * 1,000,000,000, or near an integer split factor for share units; the head moves), `changed`
 * (anything else; the head moves).
 */
export type ChangeClass = 'first' | 'confirmed' | 'rounding' | 'rescaled' | 'changed';

/** How many later assertions of a group fell in each class, up to the knowledge bound. */
export interface ValueChanges {
  readonly confirmed: number;
  readonly rounding: number;
  readonly rescaled: number;
  readonly changed: number;
}

/** Whether a sub-year label was placed in a fiscal year on file (`anchored`) or in the year after the latest one (`extrapolated`). */
export type LabelBasis = 'anchored' | 'extrapolated';

/** How a computed label compares with the `fy` and `fp` of the filing whose focus period it is. */
export type LabelCheck = 'agrees' | 'disagrees' | 'unchecked';

/** The computed label of one slot. */
export interface SlotLabel {
  readonly slot: RecordId;
  readonly label: FiscalLabel;
  readonly basis: LabelBasis;
  readonly check: LabelCheck;
}

/**
 * The labels of one entity's slots: the whole set, which applies from the commit that writes it
 * until a later commit writes another. Snapshots of earlier commits keep the set they had.
 */
export interface EntityLabels {
  readonly entity: EntityKey;
  readonly labels: readonly SlotLabel[];
}

/** Inclusive dates of a slot; `start` is null for an instant. */
export interface DateRange {
  readonly start: IsoDate | null;
  readonly end: IsoDate;
}

/**
 * The address of a period group: one company, concept and unit, and either a fiscal label (slots
 * whose dates differ by at most 7 days share it) or, for an unlabelled slot, its exact dates.
 */
export interface PeriodKey {
  readonly entity: EntityKey;
  readonly concept: ConceptId;
  readonly unit: string;
  readonly period:
    | { readonly by: 'label'; readonly label: FiscalLabel }
    | { readonly by: 'dates'; readonly dates: DateRange };
}

/**
 * The slots one period key groups, ordered by `(end, start, id)`. `basis` and `check` are null for
 * an unlabelled group; `check` is `disagrees` if any slot disagrees, else `agrees` if any agrees.
 */
export interface PeriodGroup {
  readonly key: PeriodKey;
  readonly slots: readonly StoredSlot[];
  readonly basis: LabelBasis | null;
  readonly check: LabelCheck | null;
}

/** An assertion with the slot and filing it refers to. */
export interface FactRow {
  readonly assertion: StoredAssertion;
  readonly slot: StoredSlot;
  readonly filing: StoredFiling;
}

/**
 * One assertion in a group's history, with its class and the head value after it. Rows are in
 * read order: by `(filing.filed, filing.accepted, filing.accession, assertion id)`, a null
 * `accepted` sorting first.
 */
export interface HistoryRow extends FactRow {
  readonly class: ChangeClass;
  readonly head: Decimal;
}

/** The value a group holds at a knowledge bound, and how it got there. */
export interface GroupHead {
  readonly group: PeriodGroup;
  readonly head: FactRow;
  readonly changes: ValueChanges;
}

/** A page request: `cursor` is null for the first page; `limit` is at most 200. */
export interface PageRequest {
  readonly cursor: string | null;
  readonly limit: number;
}

/** One page of a group's history; `nextCursor` is null on the last page. */
export interface HistoryPage {
  readonly rows: readonly HistoryRow[];
  readonly nextCursor: string | null;
}

/** A labelled fiscal period of a company, with the dates of its earliest-ending slot. */
export interface FiscalPeriod {
  readonly label: FiscalLabel;
  readonly dates: DateRange;
}

/**
 * A passage read at a valid date and a knowledge bound. `in_force` carries the version and its
 * derived `validTo` (exclusive; null while current). `not_in_force` carries every range the
 * citation was in force under the same knowledge bound.
 */
export type PassageRead =
  | {
      readonly status: 'in_force';
      readonly passage: StoredPassage;
      readonly validTo: IsoDate | null;
    }
  | { readonly status: 'not_in_force'; readonly inForce: readonly InForceRange[] };

/**
 * A full-text query. `terms` are stems from `lexicalTerms`, at most 16, joined with AND or OR.
 * Each term is matched as an FTS5-indexed stem and never stemmed again: Porter stemming is not
 * idempotent, so the term `apprais` (the stem of "appraisals") matches "appraisals" even though
 * FTS5 would stem the query word `apprais` to `apprai`.
 * `at` null searches the versions in force at each part's `up_to_date_as_of` under latest
 * knowledge; otherwise the versions `passageAt` selects at that valid date and knowledge bound.
 */
export interface ChunkQuery {
  readonly terms: readonly string[];
  readonly mode: 'and' | 'or';
  readonly limit: number;
  readonly entity: EntityKey | null;
  readonly at: { readonly validAt: IsoDate; readonly known: KnownDate } | null;
}

/** A chunk that matched, with its BM25 score negated so that higher is better. */
export interface ChunkHit {
  readonly chunk: number;
  readonly passage: RecordId;
  readonly n: number;
  readonly heading: string;
  readonly text: string;
  readonly tokens: number;
  readonly score: number;
}

/**
 * A full-text query over concept labels and descriptions, limited to concepts `entity` reports
 * when set. `terms` are matched as FTS5-indexed stems, as in `ChunkQuery`.
 */
export interface ConceptQuery {
  readonly terms: readonly string[];
  readonly mode: 'and' | 'or';
  readonly limit: number;
  readonly entity: EntityKey | null;
}

/** A concept that matched, BM25 negated so that higher is better. */
export interface ConceptHit {
  readonly concept: ConceptId;
  readonly label: string | null;
  readonly description: string | null;
  readonly score: number;
}

/**
 * A search unit cut from one passage version: derived, not a record. `n` counts from 0 within the
 * passage; `tokens` is the pinned estimate. Tombstones get no chunks.
 */
export interface ChunkDraft {
  readonly passage: RecordId;
  readonly n: number;
  readonly heading: string;
  readonly text: string;
  readonly tokens: number;
}

/**
 * All chunk vectors of one embedding model in this snapshot, ordered by chunk: the `dim` floats
 * from `i * dim` in `vectors` belong to the chunk numbered `chunks[i]`.
 */
export interface ChunkVectors {
  readonly model: string;
  readonly dim: number;
  readonly chunks: readonly number[];
  readonly vectors: Float32Array;
}

/**
 * The `SourceState.detail` key of the `ecfr` source that records whether the newest `titles.json`
 * fetched reported an import in progress: the value `true` while it does, `false` otherwise.
 * `buildSnapshot` refuses with `E_ECFR_IMPORT_IN_PROGRESS` while the value is `true`.
 */
export const ECFR_IMPORT_IN_PROGRESS_DETAIL = 'ecfr:import_in_progress';

/** What a source last reported about itself. `checkedAt` is wall-clock time and is served only by status. */
export interface SourceState {
  readonly source: SourceId;
  readonly normalizerVersion: number;
  readonly checkedAt: IsoTimestamp | null;
  /** Source facts such as `ecfr:12:up_to_date_as_of`, sorted by key. */
  readonly detail: readonly (readonly [string, string])[];
}

/**
 * The snapshot a reader serves. `published` is the latest known date among its records (filing
 * `filed`, passage `knownFrom`), so it moves only when data does; null for an empty snapshot.
 */
export interface SnapshotInfo {
  readonly id: SnapshotId;
  readonly seq: number;
  readonly manifest: Manifest;
  readonly published: IsoDate | null;
}

/**
 * Reads over one snapshot. Every method is deterministic for a given snapshot: results are
 * ordered as documented, never by insertion order. Versioned records return the current version,
 * the greatest `(asOf, id)`.
 */
export interface StoreReader {
  snapshot(): SnapshotInfo;
  entity(key: EntityKey): StoredEntity | undefined;
  /** Every entity's current version, in key order. Name matching runs over this list. */
  entities(): readonly StoredEntity[];
  concept(key: ConceptId): StoredConcept | undefined;
  /** The concepts with at least one assertion for `entity`, in key order. */
  conceptsOf(entity: EntityKey): readonly ConceptId[];
  filing(accession: Accession): StoredFiling | undefined;
  /** The period groups of a company and concept, in one unit or all, ordered by `(unit, end, start)`. */
  groups(entity: EntityKey, concept: ConceptId, unit?: string): readonly PeriodGroup[];
  group(key: PeriodKey): PeriodGroup | undefined;
  /** The group's head at `known`; undefined when no assertion of the group is known by then. */
  head(key: PeriodKey, known: Known): GroupHead | undefined;
  /** The group's history up to `known`. A cursor from another query fails with `E_BAD_CURSOR`. */
  history(key: PeriodKey, known: Known, page: PageRequest): Result<HistoryPage, HabitatError>;
  /** The company's labelled periods, ordered by `(dates.end, periodClass order)`. */
  fiscalPeriods(entity: EntityKey): readonly FiscalPeriod[];
  /** Every version of one citation, ordered by `(validFrom, knownFrom, id)`. */
  passageVersions(entity: EntityKey, path: string): readonly StoredPassage[];
  passageAt(entity: EntityKey, path: string, validAt: IsoDate, known: KnownDate): PassageRead;
  passage(id: RecordId): StoredPassage | undefined;
  /** Every citation of a part that has any version, in document order. */
  passagePaths(entity: EntityKey): readonly string[];
  /** The current coverage statements of `scope`, ordered by kind. */
  coverage(scope: EntityKey): readonly StoredCoverage[];
  /** The stems FTS5's tokenizer makes of `text`, in order, with stop stems removed. */
  lexicalTerms(text: string): readonly string[];
  /** Chunks matching the query, ordered by `(score rounded to 6 decimals descending, chunk)`. */
  searchChunks(query: ChunkQuery): readonly ChunkHit[];
  /**
   * Concepts matching the query, ordered by `(score rounded to 6 decimals descending, concept)`.
   * Each concept key is indexed once, with the text of its current version among the rows the
   * database holds. A hit always carries the text of the key's current version at this snapshot: a
   * key whose indexed text is from a later version (possible only in the working store) is not
   * found.
   */
  searchConcepts(query: ConceptQuery): readonly ConceptHit[];
  /** The vectors of `model`, or undefined when none were written for this snapshot. */
  chunkVectors(model: string): ChunkVectors | undefined;
  sourceStates(): readonly SourceState[];
}

/**
 * One ingest commit: the drafts a normalizer produced for some units, plus what is derived from
 * them. Each entry of `labels` is the listed entity's whole set of labels from this commit on;
 * entities not listed keep theirs. Chunks are added once per `(passage, n)`.
 */
export interface CommitBatch {
  readonly source: SourceId;
  readonly normalizerVersion: number;
  readonly drafts: readonly Draft[];
  readonly labels: readonly EntityLabels[];
  readonly chunks: readonly ChunkDraft[];
}

/**
 * The outcome of a commit. `seq` is the new commit number, or null when no record was new (no
 * commit is recorded then). `added` counts new rows per kind; `snapshot` is the id of the store's
 * state after the commit.
 */
export interface CommitResult {
  readonly seq: number | null;
  readonly added: readonly (readonly [RecordKind, number])[];
  readonly unchanged: number;
  readonly snapshot: SnapshotId;
}

/** The versions a working store puts into every manifest it computes. */
export interface ManifestVersions {
  readonly encodingVersion: number;
  readonly chunkerVersion: number;
  readonly metricMapHash: Sha256Hex;
}

/** One fetch attempt. `blob` is null when no body was kept (any status but success). */
export interface FetchLogEntry {
  readonly url: string;
  readonly cursor: string;
  readonly fetchedAt: IsoTimestamp;
  readonly status: number;
  readonly blob: Sha256Hex | null;
}

/**
 * Writes to the working store, the only writer. Record tables are append-only: a commit inserts
 * each draft once by id and never updates or deletes a record.
 */
export interface StoreWriter {
  /**
   * Inserts a batch in one transaction. Fails with `E_SEC_FILING_CONFLICT` when a filing differs
   * from a stored one with the same accession; nothing is written then.
   */
  commit(batch: CommitBatch): Result<CommitResult, HabitatError>;
  recordFetch(entry: FetchLogEntry): void;
  /** The latest successful fetch of `(url, cursor)`, or undefined when there is none. */
  lastFetch(url: string, cursor: string): FetchLogEntry | undefined;
  setSourceState(state: SourceState): void;
  /** Chunks that have no vector for `model` yet, ordered by `(passage, n)`. */
  chunksWithoutVectors(model: string): readonly ChunkDraft[];
  /** Stores one vector per chunk for `model`, replacing any already stored for the same chunk. */
  writeChunkVectors(model: string, rows: readonly ChunkVector[]): void;
}

/** One chunk's embedding; every vector of one model has the same length. */
export interface ChunkVector {
  readonly passage: RecordId;
  readonly n: number;
  readonly vector: Float32Array;
}
