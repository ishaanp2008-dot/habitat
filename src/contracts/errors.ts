import type { Accession, ConceptId, Decimal, EntityKey, IsoDate, RecordId } from './ids.ts';

/**
 * Stable error codes. Every error an HTTP client, an MCP client or the CLI can see carries one of
 * these, and the text shown for it starts with the code (`E_BAD_INPUT: ...`). Codes are never
 * renamed or reused.
 */
export const ErrorCode = {
  /** A request, tool call, flag or file failed validation. */
  E_BAD_INPUT: 'E_BAD_INPUT',
  /** A request is over a hard cap (cells, `k`, query length, page size, token budget, body size). */
  E_CAP_EXCEEDED: 'E_CAP_EXCEEDED',
  /** A citation does not parse as a CFR section citation. */
  E_BAD_CITATION: 'E_BAD_CITATION',
  /** A pagination cursor was not produced by this server for this query and snapshot. */
  E_BAD_CURSOR: 'E_BAD_CURSOR',
  /** No record has the requested id. */
  E_NO_SUCH_RECORD: 'E_NO_SUCH_RECORD',
  /** No served snapshot matches the requested id or prefix. */
  E_SNAPSHOT_NOT_FOUND: 'E_SNAPSHOT_NOT_FOUND',
  /** A snapshot id prefix matches more than one served snapshot. */
  E_SNAPSHOT_AMBIGUOUS: 'E_SNAPSHOT_AMBIGUOUS',
  /** A snapshot file's recomputed ids, digest or manifest do not match what it claims. */
  E_SNAPSHOT_INVALID: 'E_SNAPSHOT_INVALID',
  /**
   * A snapshot file was built by other code: its manifest's encoding version, chunker version,
   * metric map hash or a normalizer version differs from the running code's, so `serve` and `mcp`
   * refuse to read it.
   */
  E_SNAPSHOT_CODE_MISMATCH: 'E_SNAPSHOT_CODE_MISMATCH',
  /** The working store or a snapshot file could not be opened or written. */
  E_STORE: 'E_STORE',
  /** Fetched bytes do not have the shape the source's parser expects; the message names the path. */
  E_SOURCE_SHAPE: 'E_SOURCE_SHAPE',
  /** A host answered with a status that is not success after the retries allowed. */
  E_HTTP_STATUS: 'E_HTTP_STATUS',
  /** A response body exceeded the decompressed size cap. */
  E_HTTP_TOO_LARGE: 'E_HTTP_TOO_LARGE',
  /** A request failed below HTTP: DNS, connection, TLS or timeout. */
  E_HTTP_NETWORK: 'E_HTTP_NETWORK',
  /** An offline run needed a URL and cursor that the fetch log does not hold. */
  E_OFFLINE_MISS: 'E_OFFLINE_MISS',
  /** SEC hosts are refused while `HABITAT_USER_AGENT` is unset (SEC fair-access policy). */
  E_SEC_UA: 'E_SEC_UA',
  /** Two different filing records were produced for one accession. */
  E_SEC_FILING_CONFLICT: 'E_SEC_FILING_CONFLICT',
  /** An accession in companyfacts is missing from the submissions files that were fetched. */
  E_SEC_ACCESSION_MISSING: 'E_SEC_ACCESSION_MISSING',
  /** `fy` or `fp` varies among the facts of one accession. */
  E_SEC_FISCAL_VARIES: 'E_SEC_FISCAL_VARIES',
  /**
   * The eCFR reports an import in progress; nothing is committed, and no snapshot is built, until
   * it ends.
   */
  E_ECFR_IMPORT_IN_PROGRESS: 'E_ECFR_IMPORT_IN_PROGRESS',
  /** A key in an eCFR versions list has no fetched observation, so the section cannot be normalized. */
  E_ECFR_INCOMPLETE_CHAIN: 'E_ECFR_INCOMPLETE_CHAIN',
  /**
   * The applying eCFR versions list of a part lacks a row another logged list of the part has,
   * adds a row not issued after that list's `latest_issue_date`, or has another floor. The part
   * and its sections fail; the fix is a rebuild into a new data directory.
   */
  E_ECFR_LIST_REGRESSED: 'E_ECFR_LIST_REGRESSED',
  /** A benchmark request was not started because it could cross the spending cap. */
  E_BUDGET_CAP: 'E_BUDGET_CAP',
  /** The model provider refused a request because the account reached its spending limit. */
  E_SPEND_LIMIT: 'E_SPEND_LIMIT',
  /** A model call failed after the retries allowed, or the model stopped with a refusal. */
  E_MODEL: 'E_MODEL',
} as const;

/** One of the stable error codes. */
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** An expected failure, returned as a value. `message` is one line that says what to do. */
export interface HabitatError {
  readonly code: ErrorCode;
  readonly message: string;
}

/**
 * Not-found codes that describe the corpus, not the world: what Habitat holds stops short of the
 * question.
 */
export const COVERAGE_CODES = [
  'outside_corpus',
  'before_coverage',
  'after_coverage',
  'not_tagged_in_source',
] as const;

/** Not-found codes that are answers: the question is inside coverage and the thing does not exist. */
export const IN_COVERAGE_CODES = [
  'no_such_period',
  'not_in_force',
  'only_year_to_date',
  'ambiguous_entity',
  'unknown_metric',
] as const;

export type CoverageCode = (typeof COVERAGE_CODES)[number];

export type InCoverageCode = (typeof IN_COVERAGE_CODES)[number];

export type NotFoundCode = CoverageCode | InCoverageCode;

/** An entity offered as a candidate or a near match. */
export interface EntityCandidate {
  readonly key: EntityKey;
  readonly name: string;
}

/** A dated range a passage was in force; `to` is exclusive and null while it still is. */
export interface InForceRange {
  readonly from: IsoDate;
  readonly to: IsoDate | null;
}

/** The year-to-date fact that `only_year_to_date` carries in place of the quarter asked for. */
export interface YearToDateFact {
  readonly id: RecordId;
  readonly periodClass: 'H1' | '9M' | 'FY';
  readonly start: IsoDate;
  readonly end: IsoDate;
  readonly value: Decimal;
  readonly unit: string;
  readonly accession: Accession;
  readonly filed: IsoDate;
}

/** The detail each not-found code carries. */
export interface NotFoundDetail {
  /** Up to five corpus entities that share a word with the name asked for. Says nothing about the world. */
  readonly outside_corpus: { readonly nearNames: readonly EntityCandidate[] };
  /** The coverage floor the request fell before. */
  readonly before_coverage: { readonly floor: IsoDate };
  /**
   * The last date held: the latest report date of the company, or the part's `up_to_date_as_of`.
   * For a read bounded by a knowledge date `K`, of a period the snapshot holds but nothing filed by
   * `K` reports, it is `K` itself: the bound is where coverage stops for that read.
   */
  readonly after_coverage: { readonly lastDate: IsoDate };
  /** The period exists for the company, but no candidate tag holds a value for it in companyfacts. */
  readonly not_tagged_in_source: { readonly tagsTried: readonly ConceptId[] };
  /** No reported period of the company matches; the ends of up to three nearest periods, ascending. */
  readonly no_such_period: { readonly nearestPeriodEnds: readonly IsoDate[] };
  /** No text is in force at that citation on that date; every range it was in force, ascending. */
  readonly not_in_force: { readonly inForce: readonly InForceRange[] };
  /** The quarter is not filed alone and cannot be derived; the year-to-date fact ending on its end. */
  readonly only_year_to_date: { readonly yearToDate: YearToDateFact };
  /** Several entities match the name given; all of them, in key order. */
  readonly ambiguous_entity: { readonly candidates: readonly EntityCandidate[] };
  /** No metric or concept has that name; concepts the company reports whose labels match its words. */
  readonly unknown_metric: { readonly suggestions: readonly ConceptId[] };
}

/**
 * A question Habitat declines to answer, with the reason. Coverage and in-coverage codes are never
 * mixed: `family` is fixed by `code`. `query` echoes the cell or citation asked for.
 */
export type NotFound = {
  readonly [C in NotFoundCode]: {
    readonly family: C extends CoverageCode ? 'coverage' : 'in_coverage';
    readonly code: C;
    readonly query: string;
    readonly detail: NotFoundDetail[C];
  };
}[NotFoundCode];

export function notFoundFamily(code: NotFoundCode): 'coverage' | 'in_coverage' {
  return (COVERAGE_CODES as readonly string[]).includes(code) ? 'coverage' : 'in_coverage';
}

/**
 * A not-found answer with its family fixed by its code, so a coverage statement can never be
 * filed as an in-coverage answer or the other way round.
 */
export function notFound<C extends NotFoundCode>(
  code: C,
  query: string,
  detail: NotFoundDetail[C],
): NotFound {
  // The mapped union cannot be narrowed by a generic code; the family is computed from the code.
  return { family: notFoundFamily(code), code, query, detail } as NotFound;
}
