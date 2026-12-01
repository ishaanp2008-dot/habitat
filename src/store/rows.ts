import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  RecordId,
} from '../contracts/ids.ts';
import type {
  CoverageKind,
  Draft,
  RecordKind,
  StoredAssertion,
  StoredConcept,
  StoredCoverage,
  StoredEntity,
  StoredFiling,
  StoredPassage,
  StoredSlot,
} from '../contracts/records.ts';
import { fromHex, toHex } from '../core/hash.ts';
import { canonicalPairs, canonicalSet } from './identity.ts';

/** One result row as node:sqlite returns it. */
export type Row = Record<string, SQLOutputValue>;

/** A stored record of any kind, tagged like a draft. */
export type StoredRecord =
  | { readonly kind: 'entity'; readonly record: StoredEntity }
  | { readonly kind: 'concept'; readonly record: StoredConcept }
  | { readonly kind: 'filing'; readonly record: StoredFiling }
  | { readonly kind: 'slot'; readonly record: StoredSlot }
  | { readonly kind: 'assertion'; readonly record: StoredAssertion }
  | { readonly kind: 'passage'; readonly record: StoredPassage }
  | { readonly kind: 'coverage'; readonly record: StoredCoverage };

function column(row: Row, name: string): SQLOutputValue {
  if (!(name in row)) {
    throw new TypeError(`row has no column ${name}`);
  }
  return row[name] ?? null;
}

/** A TEXT column. Throws a TypeError on any other storage class: the schema is STRICT. */
export function text(row: Row, name: string): string {
  const value = column(row, name);
  if (typeof value !== 'string') {
    throw new TypeError(`column ${name} is not text`);
  }
  return value;
}

/** A nullable TEXT column. */
export function optText(row: Row, name: string): string | null {
  return column(row, name) === null ? null : text(row, name);
}

/** An INTEGER column read as a safe JS number. */
export function int(row: Row, name: string): number {
  const value = column(row, name);
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number)) {
    throw new TypeError(`column ${name} is not a safe integer`);
  }
  return number;
}

/** A nullable INTEGER column. */
export function optInt(row: Row, name: string): number | null {
  return column(row, name) === null ? null : int(row, name);
}

/** A BLOB column. */
export function blob(row: Row, name: string): Uint8Array {
  const value = column(row, name);
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`column ${name} is not a blob`);
  }
  return value;
}

/** A 32-byte id column as lower-case hex. */
export function hexId(row: Row, name: string): RecordId {
  return toHex(blob(row, name)) as RecordId;
}

/** The 32 bytes of a hex id. Throws a TypeError for anything that is not lower-case hex. */
export function idBytes(id: string): Uint8Array {
  const bytes = fromHex(id);
  if (!bytes.ok || bytes.value.length !== 32) {
    throw new TypeError(`not a 32-byte hex id: ${id}`);
  }
  return bytes.value;
}

function jsonStrings(row: Row, name: string): string[] {
  const parsed: unknown = JSON.parse(text(row, name));
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new TypeError(`column ${name} is not a JSON string array`);
  }
  return parsed;
}

function jsonPairs(row: Row, name: string): (readonly [string, string])[] {
  const parsed: unknown = JSON.parse(text(row, name));
  const isPair = (item: unknown): item is [string, string] =>
    Array.isArray(item) &&
    item.length === 2 &&
    typeof item[0] === 'string' &&
    typeof item[1] === 'string';
  if (!Array.isArray(parsed) || !parsed.every(isPair)) {
    throw new TypeError(`column ${name} is not a JSON array of string pairs`);
  }
  return parsed;
}

/** Pairs as the JSON a pairs column stores: in canonical order. */
export function pairsJson(pairs: readonly (readonly [string, string])[]): string {
  return JSON.stringify(canonicalPairs(pairs));
}

const flag = (value: boolean): bigint => (value ? 1n : 0n);

/** The SQL that inserts one record row of each kind; parameters as `insertParams` lists them. */
export const INSERT_SQL: Readonly<Record<RecordKind, string>> = {
  entity:
    'INSERT INTO entity (id, key, kind, name, tickers, former_names, attrs, as_of, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  concept:
    'INSERT INTO concept (id, key, label, description, as_of, seq) VALUES (?, ?, ?, ?, ?, ?)',
  filing:
    'INSERT INTO filing (id, accession, cik, form, filed, accepted, report_date, report_date_from, fy, fp, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  slot: 'INSERT INTO slot (id, entity, concept, unit, start_date, end_date, seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
  assertion: 'INSERT INTO assertion (id, slot, value, filing, seq) VALUES (?, ?, ?, ?, ?)',
  passage:
    'INSERT INTO passage (id, entity, path, heading, text, removed, valid_from, valid_from_is_floor, known_from, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  coverage:
    'INSERT INTO coverage (id, scope, kind, from_date, to_date, detail, as_of, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
};

/**
 * The parameters of `INSERT_SQL` for one draft: integers as BigInt, decimals and dates as strings,
 * ids as 32-byte blobs, sets and pairs as JSON in canonical order.
 */
export function insertParams(draft: Draft, id: Uint8Array, seq: bigint): SQLInputValue[] {
  switch (draft.kind) {
    case 'entity': {
      const r = draft.record;
      return [
        id,
        r.key,
        r.kind,
        r.name,
        JSON.stringify(canonicalSet(r.tickers)),
        JSON.stringify(canonicalSet(r.formerNames)),
        pairsJson(r.attrs),
        r.asOf,
        seq,
      ];
    }
    case 'concept': {
      const r = draft.record;
      return [id, r.key, r.label, r.description, r.asOf, seq];
    }
    case 'filing': {
      const r = draft.record;
      const fy = r.fy === null ? null : BigInt(r.fy);
      return [
        id,
        r.accession,
        r.cik,
        r.form,
        r.filed,
        r.accepted,
        r.reportDate,
        r.reportDateFrom,
        fy,
        r.fp,
        seq,
      ];
    }
    case 'slot': {
      const r = draft.record;
      return [id, r.entity, r.concept, r.unit, r.start, r.end, seq];
    }
    case 'assertion': {
      const r = draft.record;
      return [id, idBytes(r.slot), r.value, idBytes(r.filing), seq];
    }
    case 'passage': {
      const r = draft.record;
      return [
        id,
        r.entity,
        r.path,
        r.heading,
        r.text,
        flag(r.removed),
        r.validFrom,
        flag(r.validFromIsFloor),
        r.knownFrom,
        seq,
      ];
    }
    case 'coverage': {
      const r = draft.record;
      return [id, r.scope, r.kind, r.from, r.to, pairsJson(r.detail), r.asOf, seq];
    }
  }
}

function base(row: Row, prefix: string): { readonly id: RecordId; readonly seq: number } {
  return { id: hexId(row, `${prefix}id`), seq: int(row, `${prefix}seq`) };
}

/** An entity row. */
export function entityFromRow(row: Row): StoredEntity {
  const kind = text(row, 'kind');
  if (kind !== 'company' && kind !== 'regulation') {
    throw new TypeError(`unknown entity kind ${kind}`);
  }
  return {
    ...base(row, ''),
    key: text(row, 'key') as EntityKey,
    kind,
    name: text(row, 'name'),
    tickers: jsonStrings(row, 'tickers'),
    formerNames: jsonStrings(row, 'former_names'),
    attrs: jsonPairs(row, 'attrs'),
    asOf: text(row, 'as_of') as IsoTimestamp,
  };
}

/** A concept row. */
export function conceptFromRow(row: Row): StoredConcept {
  return {
    ...base(row, ''),
    key: text(row, 'key') as ConceptId,
    label: optText(row, 'label'),
    description: optText(row, 'description'),
    asOf: text(row, 'as_of') as IsoDate,
  };
}

/** A filing row; `prefix` names columns selected under an alias such as `f_`. */
export function filingFromRow(row: Row, prefix = ''): StoredFiling {
  const from = text(row, `${prefix}report_date_from`);
  if (from !== 'submissions' && from !== 'facts') {
    throw new TypeError(`unknown report date source ${from}`);
  }
  return {
    ...base(row, prefix),
    accession: text(row, `${prefix}accession`) as Accession,
    cik: text(row, `${prefix}cik`),
    form: text(row, `${prefix}form`),
    filed: text(row, `${prefix}filed`) as IsoDate,
    accepted: optText(row, `${prefix}accepted`) as IsoTimestamp | null,
    reportDate: optText(row, `${prefix}report_date`) as IsoDate | null,
    reportDateFrom: from,
    fy: optInt(row, `${prefix}fy`),
    fp: optText(row, `${prefix}fp`),
  };
}

/** A slot row; `prefix` names columns selected under an alias. */
export function slotFromRow(row: Row, prefix = ''): StoredSlot {
  return {
    ...base(row, prefix),
    entity: text(row, `${prefix}entity`) as EntityKey,
    concept: text(row, `${prefix}concept`) as ConceptId,
    unit: text(row, `${prefix}unit`),
    start: optText(row, `${prefix}start_date`) as IsoDate | null,
    end: text(row, `${prefix}end_date`) as IsoDate,
  };
}

/** An assertion row; `prefix` names columns selected under an alias. */
export function assertionFromRow(row: Row, prefix = ''): StoredAssertion {
  return {
    ...base(row, prefix),
    slot: hexId(row, `${prefix}slot`),
    value: text(row, `${prefix}value`) as Decimal,
    filing: hexId(row, `${prefix}filing`),
  };
}

/** A passage row. */
export function passageFromRow(row: Row): StoredPassage {
  return {
    ...base(row, ''),
    entity: text(row, 'entity') as EntityKey,
    path: text(row, 'path'),
    heading: text(row, 'heading'),
    text: text(row, 'text'),
    removed: int(row, 'removed') === 1,
    validFrom: text(row, 'valid_from') as IsoDate,
    validFromIsFloor: int(row, 'valid_from_is_floor') === 1,
    knownFrom: text(row, 'known_from') as IsoDate,
  };
}

/** A coverage row. */
export function coverageFromRow(row: Row): StoredCoverage {
  const kind = text(row, 'kind');
  if (kind !== 'member' && kind !== 'sec_xbrl' && kind !== 'ecfr_part') {
    throw new TypeError(`unknown coverage kind ${kind}`);
  }
  return {
    ...base(row, ''),
    scope: text(row, 'scope') as EntityKey,
    kind: kind satisfies CoverageKind,
    from: optText(row, 'from_date') as IsoDate | null,
    to: optText(row, 'to_date') as IsoDate | null,
    detail: jsonPairs(row, 'detail'),
    asOf: text(row, 'as_of') as IsoTimestamp,
  };
}

/** Any record row of `kind`, tagged with its kind. */
export function recordFromRow(kind: RecordKind, row: Row): StoredRecord {
  switch (kind) {
    case 'entity':
      return { kind, record: entityFromRow(row) };
    case 'concept':
      return { kind, record: conceptFromRow(row) };
    case 'filing':
      return { kind, record: filingFromRow(row) };
    case 'slot':
      return { kind, record: slotFromRow(row) };
    case 'assertion':
      return { kind, record: assertionFromRow(row) };
    case 'passage':
      return { kind, record: passageFromRow(row) };
    case 'coverage':
      return { kind, record: coverageFromRow(row) };
  }
}
