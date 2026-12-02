import type { NotFound } from './errors.ts';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  FiscalLabel,
  IsoDate,
  IsoTimestamp,
  PeriodClass,
  RecordId,
  SnapshotId,
  SourceId,
} from './ids.ts';
import type { CoverageKind } from './records.ts';
import type {
  ChangeClass,
  DateRange,
  Known,
  LabelBasis,
  LabelCheck,
  ValueChanges,
} from './store.ts';

/** The answer-format version. It changes whenever the bytes of an answer for the same query and snapshot would change. */
export const ANSWER_FORMAT = 1;

/** The filing a fact was read from. `url` is the EDGAR filing index page. */
export interface FactSource {
  readonly accession: Accession;
  readonly form: string;
  readonly filed: IsoDate;
  readonly accepted: IsoTimestamp | null;
  readonly reportDate: IsoDate | null;
  readonly url: string;
}

/**
 * The period a fact covers. `start` and `end` are the dates of the head assertion's slot;
 * `variants` lists every slot in the group, the head's included, ordered by `(end, start)`.
 */
export interface FactPeriod {
  readonly label: FiscalLabel | null;
  readonly start: IsoDate | null;
  readonly end: IsoDate;
  readonly variants: readonly DateRange[];
  readonly basis: LabelBasis | null;
  readonly check: LabelCheck | null;
}

/** One input of a derived quarter, read by `head` at the same knowledge bound as the answer. */
export interface FactInput {
  readonly id: RecordId;
  readonly periodClass: PeriodClass;
  readonly start: IsoDate;
  readonly end: IsoDate;
  readonly value: Decimal;
  readonly accession: Accession;
  readonly filed: IsoDate;
}

/** The subtraction a derived quarter came from: inputs are `[minuend, subtrahend]`. */
export interface DerivedFrom {
  readonly op: 'h1_minus_q1' | '9m_minus_h1' | 'fy_minus_9m';
  readonly inputs: readonly [FactInput, FactInput];
}

/** Another candidate tag for the same metric and period that holds a different value. */
export interface TagConflict {
  readonly concept: ConceptId;
  readonly value: Decimal;
}

/**
 * Flags on a fact, sorted and unique. `rescaled`: some change up to `known` was a rescale.
 * `derived`: the value is a subtraction of two filed values (see `derived`). `tag_conflict`:
 * another candidate tag holds a different value (see `conflicts`).
 */
export type FactFlag = 'derived' | 'rescaled' | 'tag_conflict';

/**
 * One value for one company, metric and period, as known at the envelope's `known`. Every field
 * comes from records in the snapshot or is computed from them, except the period's fiscal label,
 * which comes from the label tables stored beside the records.
 */
export interface FactAnswer {
  /** The head assertion's id; for a derived quarter, the minuend's id, `-`, the subtrahend's id. */
  readonly id: string;
  readonly entity: {
    readonly key: EntityKey;
    readonly name: string;
    readonly ticker: string | null;
  };
  /** The plain metric name asked for (`revenue`), or null when a concept was asked for directly. */
  readonly metric: string | null;
  readonly concept: ConceptId;
  readonly unit: string;
  readonly value: Decimal;
  readonly period: FactPeriod;
  /** For a derived quarter, the minuend's filing. */
  readonly source: FactSource;
  /** Up to `known`; for a derived quarter, the minuend group's counts. */
  readonly changes: ValueChanges;
  readonly flags: readonly FactFlag[];
  readonly derived: DerivedFrom | null;
  readonly conflicts: readonly TagConflict[];
  /** Whether the head at latest knowledge differs from this value; null unless the request set `hindsight`. */
  readonly laterValueExists: boolean | null;
}

/**
 * When a passage is in force. `to` is exclusive and null while current; `currentAsOf` is then the
 * part's `up_to_date_as_of`, and null otherwise. `fromIsFloor` says `from` is the coverage floor,
 * so the text was in force that day and since when is unknown.
 */
export interface PassageValidity {
  readonly from: IsoDate;
  readonly fromIsFloor: boolean;
  readonly to: IsoDate | null;
  readonly currentAsOf: IsoDate | null;
}

/**
 * How a search result matched. `termsMatched` of the query's `termsTotal` content terms occur in
 * it. Ranks are 1-based within the top 50 of each ranking, null outside it.
 */
export interface Match {
  readonly termsMatched: number;
  readonly termsTotal: number;
  readonly lexicalRank: number | null;
  readonly denseRank: number | null;
  readonly agreement: 'both' | 'lexical_only' | 'dense_only' | 'dense_unavailable';
}

/** One version of one eCFR section. */
export interface PassageAnswer {
  readonly id: RecordId;
  readonly entity: EntityKey;
  /** `12 CFR 1026.43`. */
  readonly citation: string;
  readonly heading: string;
  readonly text: string;
  /** True when the text was cut at a sentence boundary to fit the budget. */
  readonly truncated: boolean;
  readonly validity: PassageValidity;
  readonly knownFrom: IsoDate;
  /** The eCFR page for the section on the valid date read. */
  readonly url: string;
  /** Null when the passage was asked for by citation or id. */
  readonly match: Match | null;
}

/** A ranked free-text result: a passage (`ref` is its citation) or a concept (`ref` is its key). */
export interface SearchHit {
  readonly kind: 'passage' | 'concept';
  readonly id: string;
  readonly ref: string;
  readonly heading: string;
  readonly text: string;
  readonly match: Match;
}

/** One assertion in a period group's history, in read order. `head` is the head value after it. */
export interface FactHistoryRow {
  readonly kind: 'fact';
  readonly id: RecordId;
  readonly value: Decimal;
  readonly class: ChangeClass;
  readonly head: Decimal;
  readonly start: IsoDate | null;
  readonly end: IsoDate;
  readonly source: FactSource;
}

/** One version of a section in its history, ordered by `(validFrom, knownFrom, id)`. */
export interface PassageHistoryRow {
  readonly kind: 'passage';
  readonly id: RecordId;
  readonly removed: boolean;
  readonly validFrom: IsoDate;
  readonly validFromIsFloor: boolean;
  readonly knownFrom: IsoDate;
}

/** A row of `history`. */
export type HistoryEntry = FactHistoryRow | PassageHistoryRow;

/**
 * The token budget an answer was packed under. Counts are estimated by the pinned estimator.
 * Items are packed in rank order; one that does not fit is skipped and listed in `omittedIds`
 * (the first 50; `omittedCount` is the total). `truncated` is true when the first item alone
 * exceeded the budget and was cut.
 */
export interface Budget {
  readonly estimated: true;
  readonly maxTokens: number;
  readonly usedTokens: number;
  readonly omittedIds: readonly string[];
  readonly omittedCount: number;
  readonly truncated: boolean;
}

/**
 * The answer to every request, on every transport. The body is computed from the canonical query
 * (which carries `known`), the snapshot file and the code that renders it: it holds no wall-clock
 * field, and nothing in it depends on a record known after `known` unless the request set
 * `hindsight`. A change to the code that alters a body has to raise `format`.
 */
export interface Envelope {
  readonly format: typeof ANSWER_FORMAT;
  readonly snapshot: SnapshotId;
  /** The latest known date among the snapshot's records. */
  readonly published: IsoDate | null;
  readonly known: Known;
  readonly facts: readonly FactAnswer[];
  readonly passages: readonly PassageAnswer[];
  readonly hits: readonly SearchHit[];
  readonly history: readonly HistoryEntry[];
  readonly notFound: readonly NotFound[];
  /** Continues a paged history; null on the last page and for every other request. */
  readonly nextCursor: string | null;
  readonly budget: Budget;
}

/** What one entity's coverage statements say, for status. */
export interface CoverageStatus {
  readonly entity: EntityKey;
  readonly name: string;
  readonly kind: CoverageKind;
  readonly from: IsoDate | null;
  readonly to: IsoDate | null;
}

/**
 * When a source was last checked. The only wall-clock time Habitat serves, and only over HTTP
 * (`/v1/status`): the MCP `habitat_status` tool sends `checkedAt: null` for every source, so an
 * agent is never shown a check time.
 */
export interface SourceStatus {
  readonly source: SourceId;
  readonly normalizerVersion: number;
  readonly checkedAt: IsoTimestamp | null;
}

/** The status answer: the only response that carries wall-clock time (`checkedAt`). */
export interface StatusAnswer {
  readonly format: typeof ANSWER_FORMAT;
  readonly snapshot: SnapshotId;
  readonly published: IsoDate | null;
  readonly sources: readonly SourceStatus[];
  readonly coverage: readonly CoverageStatus[];
  readonly dense: { readonly available: boolean; readonly reason: string | null };
}
