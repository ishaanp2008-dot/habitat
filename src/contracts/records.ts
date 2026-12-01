import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  RecordId,
  Sha256Hex,
  SourceId,
} from './ids.ts';

/**
 * Field types used in the identity lists below, and how the canonical encoding writes each:
 * - string: 4-byte big-endian byte length, then the UTF-8 bytes.
 * - optional: one presence byte (`0x00` absent, `0x01` present), then the value; `null` is absent,
 *   so null and the empty string encode differently.
 * - integer: its decimal string, written as a string. boolean: the string `0` or `1`.
 * - set: 4-byte count, then the strings sorted by their UTF-8 bytes with duplicates removed.
 * - pairs: 4-byte count, then each pair as two strings, sorted by the first string's UTF-8 bytes.
 * Every record encodes as the version byte `0x01`, its type tag from `RECORD_TYPE_TAGS`, then the
 * fields named in `IDENTITY_FIELDS` in that order. Nothing else is in the identity.
 */
export const CANONICAL_ENCODING_VERSION = 1;

/** The kinds of record a snapshot holds. */
export type RecordKind =
  'entity' | 'concept' | 'filing' | 'slot' | 'assertion' | 'passage' | 'coverage';

/** Every record kind, in type-tag order. */
export const RECORD_KINDS: readonly RecordKind[] = [
  'entity',
  'concept',
  'filing',
  'slot',
  'assertion',
  'passage',
  'coverage',
];

/** The type tag byte written after the version byte. `manifest` is not a record but is encoded the same way. */
export const RECORD_TYPE_TAGS = {
  entity: 1,
  concept: 2,
  filing: 3,
  slot: 4,
  assertion: 5,
  passage: 6,
  coverage: 7,
  manifest: 8,
} as const satisfies Record<RecordKind | 'manifest', number>;

/**
 * A company or an eCFR part, one content-addressed version of it. The current version in a
 * snapshot is the one with the greatest `(asOf, id)`.
 *
 * Identity, in order: key (string), kind (string), name (string), tickers (set), formerNames (set),
 * attrs (pairs), asOf (string).
 */
export interface EntityDraft {
  readonly key: EntityKey;
  readonly kind: 'company' | 'regulation';
  readonly name: string;
  /** Upper-case tickers. */
  readonly tickers: readonly string[];
  readonly formerNames: readonly string[];
  /** `fiscalYearEnd` (`MMDD`), `sic`, `exchanges` (comma-joined) when the source gives them. */
  readonly attrs: readonly (readonly [string, string])[];
  /** From content, never the clock: the newest acceptance time in the submissions file, or the eCFR title's `up_to_date_as_of` at midnight UTC. */
  readonly asOf: IsoTimestamp;
}

/**
 * The label and description of an XBRL concept, one version of them.
 *
 * Identity, in order: key (string), label (optional string), description (optional string), asOf
 * (string).
 */
export interface ConceptDraft {
  readonly key: ConceptId;
  readonly label: string | null;
  readonly description: string | null;
  /**
   * 1 January of the year of the newest `filed` date in the companyfacts file the concept was read
   * from (`conceptAsOf`). The year bucket keeps a refresh within a year from minting a new version
   * of every concept a company reports.
   */
  readonly asOf: IsoDate;
}

/** The `asOf` of a concept read from a companyfacts file whose newest `filed` date is `newestFiled`. */
export function conceptAsOf(newestFiled: IsoDate): IsoDate {
  return `${newestFiled.slice(0, 4)}-01-01` as IsoDate;
}

/**
 * One SEC filing (accession) that appears in a company's companyfacts. A snapshot holds at most one
 * filing per accession; a second, different one fails the ingest with `E_SEC_FILING_CONFLICT`.
 * Whether submissions were present changes `accepted` and `reportDateFrom`, so a store first
 * ingested without them is rebuilt, not amended.
 *
 * Identity, in order: accession (string), cik (string), form (string), filed (string), accepted
 * (optional string), reportDate (optional string), reportDateFrom (string), fy (optional integer),
 * fp (optional string).
 */
export interface FilingDraft {
  readonly accession: Accession;
  /** The filer's CIK, ten digits with leading zeros. */
  readonly cik: string;
  readonly form: string;
  readonly filed: IsoDate;
  /** `acceptanceDateTime` from submissions, read as UTC; null when submissions were not available. */
  readonly accepted: IsoTimestamp | null;
  /** The period the filing reports on. Null only when submissions give an empty report date. */
  readonly reportDate: IsoDate | null;
  /** `submissions` when read from the submissions file; `facts` when it is the latest period end among the accession's facts. */
  readonly reportDateFrom: 'submissions' | 'facts';
  /** The fiscal year the filing states for itself; null on rows such as 8-Ks. Never sets a label. */
  readonly fy: number | null;
  /** The fiscal period the filing states for itself (`FY`, `Q1`, ...); null when absent. */
  readonly fp: string | null;
}

/**
 * The thing an assertion is about: one company, concept, unit and exact SEC dates. Dates are
 * inclusive, exactly as the SEC gives them; an instant has no start.
 *
 * Identity, in order: entity (string), concept (string), unit (string), start (optional string),
 * end (string).
 */
export interface SlotDraft {
  readonly entity: EntityKey;
  readonly concept: ConceptId;
  readonly unit: string;
  readonly start: IsoDate | null;
  readonly end: IsoDate;
}

/**
 * One value a filing reported for a slot: one companyfacts array element with `frame` dropped.
 * Form, filing date, acceptance time, `fy` and `fp` are read through the filing.
 *
 * Identity, in order: slot (string, the slot's record id), value (string), filing (string, the
 * filing's record id).
 */
export interface AssertionDraft {
  readonly slot: RecordId;
  readonly value: Decimal;
  readonly filing: RecordId;
}

/**
 * One version of one eCFR section: the text in force from `validFrom`, as known from `knownFrom`.
 * A record exists only where the section's canonical text changes; an unchanged reissue adds none.
 * A removal is a tombstone with `removed` true and empty heading and text. `validTo` is never
 * stored: it is the next version's `validFrom`.
 *
 * Identity, in order: entity (string), path (string), heading (string), text (string), removed
 * (boolean), validFrom (string), validFromIsFloor (boolean), knownFrom (string).
 */
export interface PassageDraft {
  /** The part, `ecfr:12:1026`. */
  readonly entity: EntityKey;
  /** The section citation, `12 CFR 1026.43`. */
  readonly path: string;
  /** The section heading as published, `§ 1026.43 Minimum standards for ...`. */
  readonly heading: string;
  /** Canonical text: the section's paragraphs in document order joined by `\n`. */
  readonly text: string;
  readonly removed: boolean;
  /** The amendment date from which this text is in force. */
  readonly validFrom: IsoDate;
  /** True when `validFrom` is the part's coverage floor: in force that day, since when unknown. */
  readonly validFromIsFloor: boolean;
  /** The earliest issue date at which the source published this text for `validFrom`. */
  readonly knownFrom: IsoDate;
}

/** The kind of a coverage statement. */
export type CoverageKind = 'member' | 'sec_xbrl' | 'ecfr_part';

/**
 * What the corpus holds for an entity. `member`: the entity is in the corpus. `sec_xbrl`: from the
 * report date of the earliest-accepted 10-K or 10-Q to the latest report date held. `ecfr_part`:
 * from the earliest date in the part's versions list (the floor) to the title's `up_to_date_as_of`.
 *
 * Identity, in order: scope (string), kind (string), from (optional string), to (optional string),
 * detail (pairs), asOf (string).
 */
export interface CoverageDraft {
  readonly scope: EntityKey;
  readonly kind: CoverageKind;
  readonly from: IsoDate | null;
  readonly to: IsoDate | null;
  /** For `sec_xbrl`, `firstAccession`; otherwise empty. */
  readonly detail: readonly (readonly [string, string])[];
  /**
   * From content, never the clock. `member`: the corpus file's `asOf` date at midnight UTC.
   * `sec_xbrl`: the `asOf` of the entity version read from the same submissions file.
   * `ecfr_part`: `to` (the title's `up_to_date_as_of`) at midnight UTC.
   */
  readonly asOf: IsoTimestamp;
}

/** A record kind's draft shape. */
export interface DraftOf {
  readonly entity: EntityDraft;
  readonly concept: ConceptDraft;
  readonly filing: FilingDraft;
  readonly slot: SlotDraft;
  readonly assertion: AssertionDraft;
  readonly passage: PassageDraft;
  readonly coverage: CoverageDraft;
}

/**
 * The identity fields of every record kind in canonical encoding order. The encoders, the schema
 * test and the documentation above all follow this one list.
 */
export const IDENTITY_FIELDS = {
  entity: ['key', 'kind', 'name', 'tickers', 'formerNames', 'attrs', 'asOf'],
  concept: ['key', 'label', 'description', 'asOf'],
  filing: [
    'accession',
    'cik',
    'form',
    'filed',
    'accepted',
    'reportDate',
    'reportDateFrom',
    'fy',
    'fp',
  ],
  slot: ['entity', 'concept', 'unit', 'start', 'end'],
  assertion: ['slot', 'value', 'filing'],
  passage: [
    'entity',
    'path',
    'heading',
    'text',
    'removed',
    'validFrom',
    'validFromIsFloor',
    'knownFrom',
  ],
  coverage: ['scope', 'kind', 'from', 'to', 'detail', 'asOf'],
} as const satisfies { readonly [K in RecordKind]: readonly (keyof DraftOf[K])[] };

/** A draft tagged with its kind: what a normalizer emits and what a commit takes. */
export type Draft = {
  readonly [K in RecordKind]: { readonly kind: K; readonly record: DraftOf[K] };
}[RecordKind];

/** A record as stored: its draft plus its id and the commit (`seq`) that first added it. */
export type Stored<D> = D & {
  readonly id: RecordId;
  /** The working-store commit that added the row, from 1. Not part of the identity. */
  readonly seq: number;
};

/** A stored entity version. */
export type StoredEntity = Stored<EntityDraft>;
/** A stored concept version. */
export type StoredConcept = Stored<ConceptDraft>;
/** A stored filing. */
export type StoredFiling = Stored<FilingDraft>;
/** A stored slot. */
export type StoredSlot = Stored<SlotDraft>;
/** A stored assertion. */
export type StoredAssertion = Stored<AssertionDraft>;
/** A stored passage version. */
export type StoredPassage = Stored<PassageDraft>;
/** A stored coverage version. */
export type StoredCoverage = Stored<CoverageDraft>;

/**
 * What a snapshot id is computed from. The snapshot id is the sha256 of the canonical encoding of
 * this manifest (type tag 8). It holds no timestamp and no embedding information.
 *
 * Identity, in order: encodingVersion (integer), normalizers (pairs of source id and integer
 * version, sorted by source id), chunkerVersion (integer), metricMapHash (string), counts (pairs of
 * record kind and integer count, sorted by kind), recordsDigest (string).
 */
export interface Manifest {
  readonly encodingVersion: number;
  readonly normalizers: readonly (readonly [SourceId, number])[];
  readonly chunkerVersion: number;
  /** The sha256 of the canonical encoding of the SEC metric map. */
  readonly metricMapHash: Sha256Hex;
  readonly counts: readonly (readonly [RecordKind, number])[];
  /** The sha256 of the raw 32-byte ids of every record row with `seq <= n`, sorted bytewise and concatenated. */
  readonly recordsDigest: Sha256Hex;
}

/** The manifest fields in canonical encoding order. */
export const MANIFEST_FIELDS = [
  'encodingVersion',
  'normalizers',
  'chunkerVersion',
  'metricMapHash',
  'counts',
  'recordsDigest',
] as const satisfies readonly (keyof Manifest)[];
