import { afterAll, describe, expect, it } from 'vitest';
import type { ConceptId, Decimal, EntityKey, IsoDate, RecordId } from '../contracts/ids.ts';
import type { StoredFiling } from '../contracts/records.ts';
import type { GroupHead, PeriodKey } from '../contracts/store.ts';
import { recordIdOf } from '../store/identity.ts';
import {
  batch,
  company,
  concept,
  fact,
  filing,
  memoryStore,
  slot,
  unwrap,
} from '../store/testing.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import { buildFactAnswer, filingUrl, variantsAt } from './fact-answer.ts';
import { candidateValue, conceptGroups, type CandidateValue } from './fact-groups.ts';

// A synthetic quarter tagged with two end dates a day apart, the second only in a later filing.
const early = slot('2024-01-01', '2024-03-30');
const late = slot('2024-01-01', '2024-03-31');
const first = filing(1, '2024-05-01');
const second = filing(2, '2024-08-01');
const store = memoryStore();
const slotId = (draft: typeof early): RecordId => recordIdOf({ kind: 'slot', record: draft });
unwrap(
  store.commit(
    batch([...fact(early, '100', first), ...fact(late, '100', second)], {
      labels: [
        {
          entity: company(),
          labels: [early, late].map((draft) => ({
            slot: slotId(draft),
            label: { fiscalYear: 2024, periodClass: 'Q1' },
            basis: 'anchored',
            check: 'unchecked',
          })),
        },
      ],
    }),
  ),
);
const reader = unwrap(store.reader());
afterAll(() => {
  store.close();
});

const key: PeriodKey = {
  entity: company(),
  concept: concept(),
  unit: 'USD',
  period: { by: 'label', label: { fiscalYear: 2024, periodClass: 'Q1' } },
};

describe('date variants', () => {
  it('list every slot with an assertion counted at the bound, ordered by end', () => {
    expect(variantsAt(reader, key, 'latest')).toEqual([
      { start: '2024-01-01', end: '2024-03-30' },
      { start: '2024-01-01', end: '2024-03-31' },
    ]);
  });

  it('never list a slot whose only assertion was filed after the bound', () => {
    expect(variantsAt(reader, key, '2024-06-01' as IsoDate)).toEqual([
      { start: '2024-01-01', end: '2024-03-30' },
    ]);
  });
});

describe('filing urls', () => {
  it('name the EDGAR index page with the CIK unpadded and the accession without dashes', () => {
    const stored = { ...first, id: 'x' as RecordId, seq: 1 } as StoredFiling;
    expect(filingUrl(stored)).toBe(
      'https://www.sec.gov/Archives/edgar/data/1/000000000124000001/0000000001-24-000001-index.htm',
    );
  });
});

describe('a derived quarter', () => {
  // Apple's second quarter of fiscal 2023 operating cash flow, derived from the fixtures.
  const fixtures = openFixtureStore();
  afterAll(() => {
    fixtures.store.close();
  });
  const apple = fixtures.reader.entity('sec:cik:0000320193' as EntityKey);
  if (apple === undefined) {
    throw new Error('the fixtures hold Apple');
  }
  const groups = conceptGroups(
    fixtures.reader,
    apple.key,
    'us-gaap:NetCashProvidedByUsedInOperatingActivities' as ConceptId,
    () => true,
  );
  const derived =
    groups === undefined
      ? undefined
      : candidateValue(
          fixtures.reader,
          groups,
          { kind: 'label', fiscalYear: 2023, periodClass: 'Q2' },
          'latest',
          true,
        );
  if (derived?.kind !== 'derived') {
    throw new Error('the fixtures derive this quarter');
  }
  const rescaledHead = (head: GroupHead): GroupHead => ({
    ...head,
    changes: { ...head.changes, rescaled: 1 },
  });
  const answer = (value: CandidateValue, latest: Decimal | undefined) =>
    buildFactAnswer(fixtures.reader, {
      entity: apple,
      metric: 'operating_cash_flow',
      value,
      conflicts: [],
      known: 'latest',
      latest,
    });

  it('is flagged rescaled when either input was rescaled, the subtrahend included', () => {
    expect(answer(derived, undefined).flags).toEqual(['derived']);
    const { derivation } = derived;
    const bySubtrahend: CandidateValue = {
      ...derived,
      derivation: { ...derivation, subtrahend: rescaledHead(derivation.subtrahend) },
    };
    expect(answer(bySubtrahend, undefined).flags).toEqual(['derived', 'rescaled']);
    const byMinuend: CandidateValue = {
      ...derived,
      derivation: { ...derivation, minuend: rescaledHead(derivation.minuend) },
    };
    expect(answer(byMinuend, undefined).flags).toEqual(['derived', 'rescaled']);
  });

  it('says whether the latest value differs from its own, and nothing without hindsight', () => {
    const own = derived.derivation.quarter.value;
    expect(answer(derived, undefined).laterValueExists).toBeNull();
    expect(answer(derived, own).laterValueExists).toBe(false);
    expect(answer(derived, '1' as Decimal).laterValueExists).toBe(true);
  });
});
