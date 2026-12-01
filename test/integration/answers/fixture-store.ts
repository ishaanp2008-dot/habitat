import { CANONICAL_ENCODING_VERSION } from '../../../src/contracts/records.ts';
import type { Fetched, PlanItem } from '../../../src/contracts/source.ts';
import type { StoreReader } from '../../../src/contracts/store.ts';
import { parseSha256Hex } from '../../../src/contracts/ids.ts';
import { createEcfrAdapter } from '../../../src/sources/ecfr/adapter.ts';
import type { EcfrParsed } from '../../../src/sources/ecfr/types.ts';
import { secAdapter } from '../../../src/sources/sec/adapter.ts';
import { metricMapHash } from '../../../src/sources/sec/metrics.ts';
import { CHUNKER_VERSION } from '../../../src/text/chunk.ts';
import { recordIdOf } from '../../../src/store/identity.ts';
import { openStore, type WorkingStore } from '../../../src/store/working.ts';
import { ecfrFixture, ecfrManifest } from '../../fixtures/ecfr/load.ts';
import { APPLE, fetchedFixtures, TOOTSIE } from '../../fixtures/sec/load.ts';

/** An in-memory working store holding every committed fixture, and a reader over its last commit. */
export interface FixtureStore {
  readonly store: WorkingStore;
  readonly reader: StoreReader;
}

const ecfr = createEcfrAdapter({
  passageId: (record) => recordIdOf({ kind: 'passage', record }),
});

function fetchedEcfr(): Fetched<EcfrParsed>[] {
  // Parser-only fixtures stand for sections the cut versions lists leave out; no plan asks for them.
  const replayed = ecfrManifest().files.filter((file) => file.replay);
  return replayed.map((file) => {
    const match = /^section-(\d+)-(.+)-\d{4}-\d{2}-\d{2}\.xml$/.exec(file.name);
    const item: PlanItem = {
      url: file.planUrl,
      cursor: file.cursor,
      unit: match === null ? null : `${match[1] ?? ''} CFR ${match[2] ?? ''}`,
    };
    const parsed = ecfr.parse(item, ecfrFixture(file.name).bytes);
    const blob = parseSha256Hex(file.sha256);
    if (!parsed.ok || !blob.ok) {
      throw new Error(`fixture ${file.name} does not parse`);
    }
    return { item, blob: blob.value, parsed: parsed.value };
  });
}

/**
 * Normalizes every committed SEC and eCFR fixture through the real adapters and commits each unit
 * to a new in-memory working store, as an offline ingest would. Throws on any failure: the
 * fixtures are fixed, so a failure here is a broken build, not a test outcome.
 */
export function openFixtureStore(): FixtureStore {
  const opened = openStore(':memory:', {
    encodingVersion: CANONICAL_ENCODING_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    metricMapHash: metricMapHash(),
  });
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  const store = opened.value;
  const commit = (
    source: 'sec' | 'ecfr',
    normalizerVersion: number,
    unit: ReturnType<typeof secAdapter.normalize>,
  ): void => {
    if (!unit.ok) {
      throw new Error(unit.error.message);
    }
    const done = store.commit({ source, normalizerVersion, ...unit.value });
    if (!done.ok) {
      throw new Error(done.error.message);
    }
  };
  for (const cik of [APPLE, TOOTSIE]) {
    commit('sec', secAdapter.normalizerVersion, secAdapter.normalize(cik, fetchedFixtures(cik)));
  }
  const fetched = fetchedEcfr();
  const units = [
    ...new Set(fetched.flatMap(({ item }) => (item.unit === null ? [] : [item.unit]))),
  ];
  for (const unit of units.sort()) {
    commit('ecfr', ecfr.normalizerVersion, ecfr.normalize(unit, fetched));
  }
  const reader = store.reader();
  if (!reader.ok) {
    throw new Error(reader.error.message);
  }
  return { store, reader: reader.value };
}
