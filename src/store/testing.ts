import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HabitatError } from '../contracts/errors.ts';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  Sha256Hex,
  SourceId,
} from '../contracts/ids.ts';
import {
  CANONICAL_ENCODING_VERSION,
  type Draft,
  type FilingDraft,
  type PassageDraft,
  type SlotDraft,
} from '../contracts/records.ts';
import type {
  ChunkDraft,
  CommitBatch,
  EntityLabels,
  ManifestVersions,
} from '../contracts/store.ts';
import type { Result } from '../core/result.ts';
import { chunkParagraphs } from '../text/chunk.ts';
import { recordIdOf } from './identity.ts';
import { openStore, type WorkingStore } from './working.ts';

// Builders of synthetic records for the store's tests. Every value here is made up for the test
// that uses it; none is a fact about a real company or regulation.

/** The manifest versions the tests use. */
export const testVersions: ManifestVersions = {
  encodingVersion: CANONICAL_ENCODING_VERSION,
  chunkerVersion: 1,
  metricMapHash: '0'.repeat(64) as Sha256Hex,
};

/** A synthetic company key. */
export const company = (n = 1): EntityKey => `sec:cik:${String(n).padStart(10, '0')}` as EntityKey;

/** A synthetic eCFR part key. */
export const part = (n = 1): EntityKey => `ecfr:99:${String(n)}` as EntityKey;

/** A concept id. */
export const concept = (tag = 'Revenues'): ConceptId => `us-gaap:${tag}` as ConceptId;

/** The value of a test helper that must succeed; throws with the error code otherwise. */
export function unwrap<T>(result: Result<T, HabitatError>): T {
  if (!result.ok) {
    throw new Error(`test setup: ${result.error.message}`);
  }
  return result.value;
}

/** A new in-memory working store with `testVersions`. */
export function memoryStore(): WorkingStore {
  return unwrap(openStore(':memory:', testVersions));
}

/** A fresh directory under the system temp folder, removed by the returned function. */
export function tempDir(): { readonly path: string; readonly remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), 'habitat-store-'));
  const remove = (): void => {
    rmSync(path, { recursive: true, force: true });
  };
  return { path, remove };
}

/** A slot of `company(1)` and `concept()` in USD unless overridden. */
export function slot(
  start: string | null,
  end: string,
  overrides: Partial<SlotDraft> = {},
): SlotDraft {
  return {
    entity: company(),
    concept: concept(),
    unit: 'USD',
    start: start as IsoDate | null,
    end: end as IsoDate,
    ...overrides,
  };
}

/** A filing of `company(1)` numbered `n`, filed on `filed`. */
export function filing(
  n: number,
  filed: string,
  accepted: string | null = null,
  overrides: Partial<FilingDraft> = {},
): FilingDraft {
  return {
    accession: `0000000001-24-${String(n).padStart(6, '0')}` as Accession,
    cik: '0000000001',
    form: '10-Q',
    filed: filed as IsoDate,
    accepted: accepted as IsoTimestamp | null,
    reportDate: null,
    reportDateFrom: 'facts',
    fy: null,
    fp: null,
    ...overrides,
  };
}

/** The slot, filing and assertion drafts of one reported value. */
export function fact(at: SlotDraft, value: string, by: FilingDraft): [Draft, Draft, Draft] {
  const slotDraft: Draft = { kind: 'slot', record: at };
  const filingDraft: Draft = { kind: 'filing', record: by };
  const assertion: Draft = {
    kind: 'assertion',
    record: {
      slot: recordIdOf(slotDraft),
      value: value as Decimal,
      filing: recordIdOf(filingDraft),
    },
  };
  return [slotDraft, filingDraft, assertion];
}

/** A passage version of `part(1)`. */
export function passage(
  path: string,
  validFrom: string,
  knownFrom: string,
  text: string,
  overrides: Partial<PassageDraft> = {},
): PassageDraft {
  const removed = overrides.removed ?? false;
  return {
    entity: part(),
    path,
    heading: removed ? '' : `Heading of ${path}`,
    text: removed ? '' : text,
    removed,
    validFrom: validFrom as IsoDate,
    validFromIsFloor: false,
    knownFrom: knownFrom as IsoDate,
    ...overrides,
  };
}

/** A tagged passage draft. */
export const passageDraft = (record: PassageDraft): Draft => ({ kind: 'passage', record });

/**
 * The chunk drafts the eCFR adapter emits for a passage: its paragraphs (its text split at `\n`)
 * cut by `chunkParagraphs`, numbered from 0, each with the passage's heading. None for a tombstone
 * or an empty text.
 */
export function chunksOf(record: PassageDraft): ChunkDraft[] {
  if (record.removed || record.text === '') {
    return [];
  }
  const id = recordIdOf(passageDraft(record));
  return chunkParagraphs(record.text.split('\n')).map((cut, n) => ({
    passage: id,
    n,
    heading: record.heading,
    text: cut.text,
    tokens: cut.tokens,
  }));
}

/** A commit batch from `sec` (unless overridden) with normalizer version 1. */
export function batch(
  drafts: readonly Draft[],
  extra: {
    readonly labels?: readonly EntityLabels[];
    readonly chunks?: readonly ChunkDraft[];
    readonly source?: SourceId;
    readonly normalizerVersion?: number;
  } = {},
): CommitBatch {
  return {
    source: extra.source ?? 'sec',
    normalizerVersion: extra.normalizerVersion ?? 1,
    drafts,
    labels: extra.labels ?? [],
    chunks: extra.chunks ?? [],
  };
}
