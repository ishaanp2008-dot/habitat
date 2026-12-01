import type { Decimal } from '../core/decimal.ts';
import { err, ok, type Result } from '../core/result.ts';

export type { IsoDate, IsoTimestamp } from '../core/date.ts';

declare const entityKeyBrand: unique symbol;
declare const conceptIdBrand: unique symbol;
declare const recordIdBrand: unique symbol;
declare const snapshotIdBrand: unique symbol;
declare const sha256HexBrand: unique symbol;
declare const accessionBrand: unique symbol;

/**
 * The natural key of an entity: `sec:cik:` and ten digits for a company (`sec:cik:0000320193`), or
 * `ecfr:<title>:<part>` for one part of the eCFR (`ecfr:12:1026`), title and part without leading
 * zeros. Only `parseEntityKey`, `secEntityKey` and `ecfrEntityKey` produce one.
 */
export type EntityKey = string & { readonly [entityKeyBrand]: true };

/** A taxonomy-qualified XBRL concept, `taxonomy:Tag` (`us-gaap:Revenues`, `dei:EntityCommonStockSharesOutstanding`). */
export type ConceptId = string & { readonly [conceptIdBrand]: true };

/** A record id: the sha256 of the record's canonical encoding, as 64 lower-case hex characters. */
export type RecordId = string & { readonly [recordIdBrand]: true };

/** A snapshot id: the sha256 of the canonical encoding of its manifest, as 64 lower-case hex characters. */
export type SnapshotId = string & { readonly [snapshotIdBrand]: true };

/** Any other sha256 digest (a fetched blob, the records digest, the metric map) as 64 lower-case hex characters. */
export type Sha256Hex = string & { readonly [sha256HexBrand]: true };

/** An SEC accession number exactly as EDGAR writes it, `0000320193-23-000106`. */
export type Accession = string & { readonly [accessionBrand]: true };

/**
 * An exact decimal in canonical form: `0`, or an optional `-`, an integer part without leading
 * zeros (`0` when the magnitude is below one), and an optional `.` with digits that do not end in
 * `0`. No exponent, no `+`, no negative zero. Two decimals are numerically equal exactly when their
 * strings are equal.
 */
export type { Decimal } from '../core/decimal.ts';

/** The data sources of v0.1. */
export type SourceId = 'sec' | 'ecfr';

/** Every source id, in the order manifests list them. */
export const SOURCE_IDS: readonly SourceId[] = ['ecfr', 'sec'];

/**
 * The class of a fiscal period. Durations: `FY` (350 to 380 days), `Q1` to `Q4` (80 to 100 days),
 * `H1` and `9M` (six and nine months from the fiscal year start). `instant` is a balance at the end
 * of a fiscal quarter or year.
 */
export type PeriodClass = 'FY' | 'Q1' | 'Q2' | 'Q3' | 'Q4' | 'H1' | '9M' | 'instant';

/** The period classes that are durations. */
export type DurationClass = Exclude<PeriodClass, 'instant'>;

/** Every period class, durations first in the order of their length, then `instant`. */
export const PERIOD_CLASSES: readonly PeriodClass[] = [
  'Q1',
  'Q2',
  'Q3',
  'Q4',
  'H1',
  '9M',
  'FY',
  'instant',
];

/** A quarter of a fiscal year; quarter 4 ends on the fiscal year end. */
export type FiscalQuarter = 1 | 2 | 3 | 4;

/** A fiscal label of a duration: `{ fiscalYear: 2023, periodClass: 'FY' }` is Apple's FY2023. */
export interface DurationLabel {
  readonly fiscalYear: number;
  readonly periodClass: DurationClass;
}

/**
 * A fiscal label of an instant: the balance at the end of `quarter` of `fiscalYear`. Quarter 4 is
 * the fiscal year end, so a year-end balance sheet item is `{ fiscalYear, 'instant', quarter: 4 }`.
 */
export interface InstantLabel {
  readonly fiscalYear: number;
  readonly periodClass: 'instant';
  readonly quarter: FiscalQuarter;
}

/**
 * The fiscal year and class computed for a slot from its dates. Labels are always computed, never
 * copied from the `fy` and `fp` a filing states.
 */
export type FiscalLabel = DurationLabel | InstantLabel;

/** Why an identifier string was rejected. */
export type IdErrorCode =
  | 'entity_key_malformed'
  | 'concept_id_malformed'
  | 'sha256_malformed'
  | 'accession_malformed'
  | 'decimal_not_canonical';

/** A rejected identifier string, with the input that caused it. */
export interface IdError {
  readonly code: IdErrorCode;
  readonly input: string;
}

const entityKeyPattern = /^(?:sec:cik:\d{10}|ecfr:[1-9]\d{0,1}:[1-9]\d{0,5})$/;
const conceptIdPattern = /^[a-z][a-z0-9-]*:[A-Za-z_][A-Za-z0-9_.-]*$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const accessionPattern = /^\d{10}-\d{2}-\d{6}$/;
const decimalPattern = /^(?:0|-?(?:0\.\d*[1-9]|[1-9]\d*(?:\.\d*[1-9])?))$/;
const cikPattern = /^\d{1,10}$/;

/** Parses an entity key. Rejects any other shape, including leading zeros in an eCFR title or part. */
export function parseEntityKey(input: string): Result<EntityKey, IdError> {
  return entityKeyPattern.test(input)
    ? ok(input as EntityKey)
    : err({ code: 'entity_key_malformed', input });
}

/**
 * The entity key of an SEC registrant from its CIK, with or without leading zeros. Rejects a CIK
 * that is not one to ten digits.
 */
export function secEntityKey(cik: string): Result<EntityKey, IdError> {
  if (!cikPattern.test(cik)) {
    return err({ code: 'entity_key_malformed', input: cik });
  }
  return ok(`sec:cik:${cik.padStart(10, '0')}` as EntityKey);
}

/** The entity key of one eCFR part. Rejects a title or part that is not a positive integer in range. */
export function ecfrEntityKey(title: number, part: number): Result<EntityKey, IdError> {
  return parseEntityKey(`ecfr:${String(title)}:${String(part)}`);
}

/** Parses a `taxonomy:Tag` concept id. The taxonomy is lower case; the tag keeps its case. */
export function parseConceptId(input: string): Result<ConceptId, IdError> {
  return conceptIdPattern.test(input)
    ? ok(input as ConceptId)
    : err({ code: 'concept_id_malformed', input });
}

/** Parses a record id. Upper-case hex is rejected, so one id has exactly one spelling. */
export function parseRecordId(input: string): Result<RecordId, IdError> {
  return sha256Pattern.test(input)
    ? ok(input as RecordId)
    : err({ code: 'sha256_malformed', input });
}

/** Parses a full 64-character snapshot id. Short forms are resolved by the store, not here. */
export function parseSnapshotId(input: string): Result<SnapshotId, IdError> {
  return sha256Pattern.test(input)
    ? ok(input as SnapshotId)
    : err({ code: 'sha256_malformed', input });
}

/** Parses a lower-case hex sha256 digest. */
export function parseSha256Hex(input: string): Result<Sha256Hex, IdError> {
  return sha256Pattern.test(input)
    ? ok(input as Sha256Hex)
    : err({ code: 'sha256_malformed', input });
}

/** Parses an accession number in EDGAR's dashed form. */
export function parseAccession(input: string): Result<Accession, IdError> {
  return accessionPattern.test(input)
    ? ok(input as Accession)
    : err({ code: 'accession_malformed', input });
}

/**
 * Accepts a string that is already a canonical decimal. It does not canonicalize: `0.10`, `1E+3`
 * and `-0` are rejected here and must go through the decimal module first.
 */
export function parseCanonicalDecimal(input: string): Result<Decimal, IdError> {
  return decimalPattern.test(input)
    ? ok(input as Decimal)
    : err({ code: 'decimal_not_canonical', input });
}

/** True when `value` is one of the period classes. */
export function isPeriodClass(value: string): value is PeriodClass {
  return (PERIOD_CLASSES as readonly string[]).includes(value);
}
