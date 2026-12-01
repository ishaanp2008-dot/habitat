import { Buffer } from 'node:buffer';
import type { HabitatError } from '../contracts/errors.ts';
import {
  SOURCE_IDS,
  parseSha256Hex,
  type RecordId,
  type SnapshotId,
  type SourceId,
} from '../contracts/ids.ts';
import {
  IDENTITY_FIELDS,
  MANIFEST_FIELDS,
  RECORD_KINDS,
  RECORD_TYPE_TAGS,
  type Draft,
  type DraftOf,
  type Manifest,
  type RecordKind,
} from '../contracts/records.ts';
import { ENCODING_VERSION, Writer } from '../core/encoding.ts';
import { recordId, sha256, toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';

type FieldOf<K extends RecordKind> = (typeof IDENTITY_FIELDS)[K][number];

// One writer per identity field. The mapped type makes a field missing from this table a type
// error, and the encoder walks IDENTITY_FIELDS, so the declared order is the only order.
type FieldWriters<K extends RecordKind> = Readonly<
  Record<FieldOf<K>, (writer: Writer, record: DraftOf[K]) => void>
>;

const entityFields: FieldWriters<'entity'> = {
  key: (w, r) => w.string(r.key),
  kind: (w, r) => w.string(r.kind),
  name: (w, r) => w.string(r.name),
  tickers: (w, r) => w.stringSet(r.tickers),
  formerNames: (w, r) => w.stringSet(r.formerNames),
  attrs: (w, r) => w.stringPairs(r.attrs),
  asOf: (w, r) => w.string(r.asOf),
};

const conceptFields: FieldWriters<'concept'> = {
  key: (w, r) => w.string(r.key),
  label: (w, r) => w.optionalString(r.label),
  description: (w, r) => w.optionalString(r.description),
  asOf: (w, r) => w.date(r.asOf),
};

const filingFields: FieldWriters<'filing'> = {
  accession: (w, r) => w.string(r.accession),
  cik: (w, r) => w.string(r.cik),
  form: (w, r) => w.string(r.form),
  filed: (w, r) => w.date(r.filed),
  accepted: (w, r) => w.optionalString(r.accepted),
  reportDate: (w, r) => w.optionalString(r.reportDate),
  reportDateFrom: (w, r) => w.string(r.reportDateFrom),
  fy: (w, r) => w.optional(r.fy, (inner, fy) => inner.integer(fy)),
  fp: (w, r) => w.optionalString(r.fp),
};

const slotFields: FieldWriters<'slot'> = {
  entity: (w, r) => w.string(r.entity),
  concept: (w, r) => w.string(r.concept),
  unit: (w, r) => w.string(r.unit),
  start: (w, r) => w.optionalString(r.start),
  end: (w, r) => w.date(r.end),
};

const assertionFields: FieldWriters<'assertion'> = {
  slot: (w, r) => w.string(r.slot),
  value: (w, r) => w.decimal(r.value),
  filing: (w, r) => w.string(r.filing),
};

const passageFields: FieldWriters<'passage'> = {
  entity: (w, r) => w.string(r.entity),
  path: (w, r) => w.string(r.path),
  heading: (w, r) => w.string(r.heading),
  text: (w, r) => w.string(r.text),
  removed: (w, r) => w.boolean(r.removed),
  validFrom: (w, r) => w.date(r.validFrom),
  validFromIsFloor: (w, r) => w.boolean(r.validFromIsFloor),
  knownFrom: (w, r) => w.date(r.knownFrom),
};

const coverageFields: FieldWriters<'coverage'> = {
  scope: (w, r) => w.string(r.scope),
  kind: (w, r) => w.string(r.kind),
  from: (w, r) => w.optionalString(r.from),
  to: (w, r) => w.optionalString(r.to),
  detail: (w, r) => w.stringPairs(r.detail),
  asOf: (w, r) => w.string(r.asOf),
};

function encodeWith<K extends RecordKind>(
  kind: K,
  writers: FieldWriters<K>,
  record: DraftOf[K],
): Uint8Array {
  const writer = new Writer(RECORD_TYPE_TAGS[kind]);
  const fields: readonly FieldOf<K>[] = IDENTITY_FIELDS[kind];
  for (const field of fields) {
    writers[field](writer, record);
  }
  return writer.finish();
}

/**
 * The canonical encoding of a draft: the version byte, its kind's type tag, then the fields of
 * `IDENTITY_FIELDS` in that order. Any field outside the identity, such as a stored row's `id` or
 * `seq`, is ignored, so a stored record encodes exactly as the draft it came from.
 */
export function encodeDraft(draft: Draft): Uint8Array {
  switch (draft.kind) {
    case 'entity':
      return encodeWith('entity', entityFields, draft.record);
    case 'concept':
      return encodeWith('concept', conceptFields, draft.record);
    case 'filing':
      return encodeWith('filing', filingFields, draft.record);
    case 'slot':
      return encodeWith('slot', slotFields, draft.record);
    case 'assertion':
      return encodeWith('assertion', assertionFields, draft.record);
    case 'passage':
      return encodeWith('passage', passageFields, draft.record);
    case 'coverage':
      return encodeWith('coverage', coverageFields, draft.record);
  }
}

/** The 32-byte id of a draft: the sha256 of `encodeDraft`. */
export function recordIdBytes(draft: Draft): Uint8Array {
  return recordId(encodeDraft(draft));
}

/** The id of a draft as 64 lower-case hex characters. Equal identity fields give equal ids. */
export function recordIdOf(draft: Draft): RecordId {
  return toHex(recordIdBytes(draft)) as RecordId;
}

const utf8 = new TextEncoder();

function byUtf8(a: string, b: string): number {
  return Buffer.compare(utf8.encode(a), utf8.encode(b));
}

/**
 * The members of a set in the order the canonical encoding writes them: deduplicated and sorted
 * by UTF-8 bytes. Stored JSON columns hold this form.
 */
export function canonicalSet(values: readonly string[]): string[] {
  return [...new Set(values)].sort(byUtf8);
}

/** Key-value pairs in the order the canonical encoding writes them: by key bytes, then value bytes. */
export function canonicalPairs(
  pairs: readonly (readonly [string, string])[],
): (readonly [string, string])[] {
  return [...pairs].sort((a, b) => byUtf8(a[0], b[0]) || byUtf8(a[1], b[1]));
}

function countText(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`manifest count must be a non-negative integer: ${String(value)}`);
  }
  return String(value);
}

type ManifestWriters = Readonly<
  Record<(typeof MANIFEST_FIELDS)[number], (writer: Writer, manifest: Manifest) => void>
>;

const manifestFields: ManifestWriters = {
  encodingVersion: (w, m) => w.integer(m.encodingVersion),
  normalizers: (w, m) => w.stringPairs(m.normalizers.map(([s, v]) => [s, countText(v)] as const)),
  chunkerVersion: (w, m) => w.integer(m.chunkerVersion),
  metricMapHash: (w, m) => w.string(m.metricMapHash),
  counts: (w, m) => w.stringPairs(m.counts.map(([k, n]) => [k, countText(n)] as const)),
  recordsDigest: (w, m) => w.string(m.recordsDigest),
};

/** The canonical encoding of a manifest (type tag 8), fields in `MANIFEST_FIELDS` order. */
export function encodeManifest(manifest: Manifest): Uint8Array {
  const writer = new Writer(RECORD_TYPE_TAGS.manifest);
  for (const field of MANIFEST_FIELDS) {
    manifestFields[field](writer, manifest);
  }
  return writer.finish();
}

/** The snapshot id of a manifest: the sha256 of its canonical encoding, as lower-case hex. */
export function snapshotIdOf(manifest: Manifest): SnapshotId {
  return toHex(sha256(encodeManifest(manifest))) as SnapshotId;
}

class ManifestReader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  #take(length: number): Uint8Array {
    if (this.#offset + length > this.#bytes.length) {
      throw new RangeError('manifest ends early');
    }
    const out = this.#bytes.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return out;
  }

  byte(): number {
    return this.#take(1)[0] ?? 0;
  }

  uint32(): number {
    const bytes = this.#take(4);
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  }

  string(): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(this.#take(this.uint32()));
  }

  integer(): number {
    const text = this.string();
    if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(Number(text))) {
      throw new RangeError(`not an integer: ${text}`);
    }
    return Number(text);
  }

  pairs(): [string, string][] {
    const count = this.uint32();
    const out: [string, string][] = [];
    for (let i = 0; i < count; i++) {
      out.push([this.string(), this.string()]);
    }
    return out;
  }

  get done(): boolean {
    return this.#offset === this.#bytes.length;
  }
}

function isSourceId(value: string): value is SourceId {
  return (SOURCE_IDS as readonly string[]).includes(value);
}

function isRecordKind(value: string): value is RecordKind {
  return (RECORD_KINDS as readonly string[]).includes(value);
}

function invalid(message: string): HabitatError {
  return { code: 'E_SNAPSHOT_INVALID', message: `E_SNAPSHOT_INVALID: ${message}` };
}

/**
 * Reads a manifest back from its canonical encoding. Accepts exactly the bytes `encodeManifest`
 * writes: anything else (a wrong tag, trailing bytes, an unknown source or kind, a malformed
 * digest, pairs out of canonical order) fails with `E_SNAPSHOT_INVALID`.
 */
export function decodeManifest(bytes: Uint8Array): Result<Manifest, HabitatError> {
  const reader = new ManifestReader(bytes);
  try {
    if (reader.byte() !== ENCODING_VERSION || reader.byte() !== RECORD_TYPE_TAGS.manifest) {
      return err(invalid('the manifest does not start with the manifest version and tag'));
    }
    const encodingVersion = reader.integer();
    const normalizers = reader.pairs();
    const chunkerVersion = reader.integer();
    const metricMapHash = parseSha256Hex(reader.string());
    const counts = reader.pairs();
    const recordsDigest = parseSha256Hex(reader.string());
    if (!reader.done || !metricMapHash.ok || !recordsDigest.ok) {
      return err(invalid('the manifest has trailing bytes or a malformed digest'));
    }
    if (!normalizers.every(([s, v]) => isSourceId(s) && /^\d+$/.test(v))) {
      return err(invalid('the manifest names an unknown source'));
    }
    if (!counts.every(([k, n]) => isRecordKind(k) && /^\d+$/.test(n))) {
      return err(invalid('the manifest counts an unknown record kind'));
    }
    const manifest: Manifest = {
      encodingVersion,
      normalizers: normalizers.map(([s, v]) => [s as SourceId, Number(v)] as const),
      chunkerVersion,
      metricMapHash: metricMapHash.value,
      counts: counts.map(([k, n]) => [k as RecordKind, Number(n)] as const),
      recordsDigest: recordsDigest.value,
    };
    const again = encodeManifest(manifest);
    if (Buffer.compare(again, bytes) !== 0) {
      return err(invalid('the manifest is not in canonical form'));
    }
    return ok(manifest);
  } catch (error) {
    return err(invalid(error instanceof Error ? error.message : 'unreadable manifest'));
  }
}
