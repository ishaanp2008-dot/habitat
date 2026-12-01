import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RecordId, Sha256Hex } from '../../../src/contracts/ids.ts';
import type { DraftOf } from '../../../src/contracts/records.ts';
import type { Fetched, FixtureEntry } from '../../../src/contracts/source.ts';
import type { SlotLabel } from '../../../src/contracts/store.ts';
import {
  companyFactsUrl,
  companyFilesOf,
  secAdapter,
  submissionsUrl,
  type SecParsed,
} from '../../../src/sources/sec/adapter.ts';
import { normalizeCompany, type NormalizedCompany } from '../../../src/sources/sec/normalize.ts';
import { secDraftId } from '../../../src/sources/sec/record-id.ts';

/** Apple Inc. */
export const APPLE = '0000320193';
/** Tootsie Roll Industries. */
export const TOOTSIE = '0000098677';

/** The folder holding `MANIFEST.json` and `blobs/`. */
export const fixtureDir = import.meta.dirname;

/** The committed fixture entries, in manifest order. */
export function fixtureManifest(): FixtureEntry[] {
  return JSON.parse(readFileSync(join(fixtureDir, 'MANIFEST.json'), 'utf8')) as FixtureEntry[];
}

/** The bytes of a committed fixture blob. */
export function fixtureBytes(sha256: Sha256Hex): Uint8Array {
  return Uint8Array.from(readFileSync(join(fixtureDir, 'blobs', sha256)));
}

function entryFor(url: string): FixtureEntry | undefined {
  return fixtureManifest().find((entry) => entry.url === url);
}

/** The text of a company's cut companyfacts file. */
export function companyFactsText(cik: string): string {
  const entry = entryFor(companyFactsUrl(cik));
  if (entry === undefined) {
    throw new Error(`no companyfacts fixture for ${cik}`);
  }
  return new TextDecoder().decode(fixtureBytes(entry.sha256));
}

/** Every fixture of a company, parsed by the adapter as an ingest would. */
export function fetchedFixtures(cik: string): Fetched<SecParsed>[] {
  const out: Fetched<SecParsed>[] = [];
  for (const url of [submissionsUrl(cik), companyFactsUrl(cik)]) {
    const entry = entryFor(url);
    if (entry === undefined) {
      continue;
    }
    const item = { url, cursor: entry.cursor, unit: cik };
    const parsed = secAdapter.parse(item, fixtureBytes(entry.sha256));
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    out.push({ item, blob: entry.sha256, parsed: parsed.value });
  }
  return out;
}

/** A company's fixtures normalized. Throws if normalization fails. */
export function normalizedFixture(cik: string): NormalizedCompany {
  const normalized = normalizeCompany(companyFilesOf(cik, fetchedFixtures(cik)));
  if (!normalized.ok) {
    throw new Error(normalized.error.message);
  }
  return normalized.value;
}

/** One assertion of a normalized company, joined to its slot, filing and the slot's label. */
export interface JoinedFact {
  readonly slotId: RecordId;
  readonly slot: DraftOf['slot'];
  readonly filing: DraftOf['filing'];
  readonly value: DraftOf['assertion']['value'];
  readonly label: SlotLabel | undefined;
}

/** Every assertion of a normalized company with its slot, filing and label. */
export function joinedFacts(company: NormalizedCompany): JoinedFact[] {
  const slots = new Map<RecordId, DraftOf['slot']>();
  const filings = new Map<RecordId, DraftOf['filing']>();
  const out: JoinedFact[] = [];
  for (const draft of company.unit.drafts) {
    if (draft.kind === 'slot') {
      slots.set(secDraftId(draft), draft.record);
    } else if (draft.kind === 'filing') {
      filings.set(secDraftId(draft), draft.record);
    }
  }
  const labels = new Map(company.unit.labels.flatMap((e) => e.labels).map((l) => [l.slot, l]));
  for (const draft of company.unit.drafts) {
    if (draft.kind !== 'assertion') {
      continue;
    }
    const slot = slots.get(draft.record.slot);
    const filing = filings.get(draft.record.filing);
    if (slot === undefined || filing === undefined) {
      throw new Error('an assertion cites a slot or filing that is not in the output');
    }
    out.push({
      slotId: draft.record.slot,
      slot,
      filing,
      value: draft.record.value,
      label: labels.get(draft.record.slot),
    });
  }
  return out;
}
