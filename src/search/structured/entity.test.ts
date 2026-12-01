import { afterAll, describe, expect, it } from 'vitest';
import type { EntityKey, IsoTimestamp } from '../../contracts/ids.ts';
import type { EntityDraft } from '../../contracts/records.ts';
import { batch, memoryStore, unwrap } from '../../store/testing.ts';
import { MAX_NEAR_NAMES, resolveEntity } from './entity.ts';

// Synthetic entities: the names are chosen to collide, and no value here describes a real filer.
function company(cik: string, name: string, tickers: string[], formerNames: string[] = []) {
  const record: EntityDraft = {
    key: `sec:cik:${cik}` as EntityKey,
    kind: 'company',
    name,
    tickers,
    formerNames,
    attrs: [],
    asOf: '2026-01-01T00:00:00.000Z' as IsoTimestamp,
  };
  return { kind: 'entity' as const, record };
}

const store = memoryStore();
unwrap(
  store.commit(
    batch([
      company('0000000001', 'Apple Inc.', ['AAPL'], ['APPLE COMPUTER INC']),
      company('0000000002', 'Apple Hospitality REIT, Inc.', ['APLE']),
      company('0000000003', 'Pineapple Holdings Corp', []),
      company('0000000004', 'Twin One Co', ['TWN']),
      company('0000000005', 'Twin One Ltd', ['TWN']),
      company('0000000006', 'Delta Echo Inc', []),
      company('0000000007', 'Delta Echo Foxtrot Inc', []),
      company('0000000008', 'Kilo Lima Inc', []),
      company('0000000009', 'Kilo Lima Mike November Inc', []),
      company('0000000010', 'Oscar Papa Quebec Romeo Sierra Tango Uniform Inc', []),
      ...Array.from({ length: 7 }, (_, i) =>
        company(`00000001${String(i).padStart(2, '0')}`, `Widget Group ${String(i)}`, []),
      ),
    ]),
  ),
);
const reader = unwrap(store.reader());
afterAll(() => {
  store.close();
});

const keyOf = (text: string, mode: 'field' | 'exact' = 'field'): string | undefined => {
  const resolved = resolveEntity(reader, text, mode);
  return resolved.status === 'found' ? resolved.entity.key : undefined;
};

describe('entity resolution', () => {
  it('takes an entity key, a CIK with or without zeros, and a ticker before any name', () => {
    expect(keyOf('sec:cik:0000000002')).toBe('sec:cik:0000000002');
    expect(keyOf('2')).toBe('sec:cik:0000000002');
    expect(keyOf('0000000001')).toBe('sec:cik:0000000001');
    expect(keyOf('aple')).toBe('sec:cik:0000000002');
  });

  it('says an unknown key or CIK is outside the corpus, without near names', () => {
    expect(resolveEntity(reader, 'sec:cik:0000009999', 'field')).toEqual({
      status: 'outside',
      nearNames: [],
    });
    expect(resolveEntity(reader, '9999', 'field').status).toBe('outside');
  });

  it('matches current and former names ignoring case, punctuation and suffixes', () => {
    expect(keyOf('APPLE INC')).toBe('sec:cik:0000000001');
    expect(keyOf('apple computer')).toBe('sec:cik:0000000001');
    expect(keyOf('Apple')).toBe('sec:cik:0000000001');
  });

  it('matches only names that hold every word asked, so a shared word never decides', () => {
    expect(keyOf('Apple Hospitality')).toBe('sec:cik:0000000002');
    expect(keyOf('Delta Echo Foxtrot')).toBe('sec:cik:0000000007');
    expect(resolveEntity(reader, 'Apple Bank', 'field')).toEqual({
      status: 'outside',
      nearNames: [
        { key: 'sec:cik:0000000001', name: 'Apple Inc.' },
        { key: 'sec:cik:0000000002', name: 'Apple Hospitality REIT, Inc.' },
      ],
    });
  });

  it('never picks among candidates that score within the margin, the margin included', () => {
    // "Delta Echo" scores 1 against its own name and 0.8 against the longer one: exactly the margin.
    expect(resolveEntity(reader, 'Delta Echo', 'field')).toEqual({
      status: 'ambiguous',
      candidates: [
        { key: 'sec:cik:0000000006', name: 'Delta Echo Inc' },
        { key: 'sec:cik:0000000007', name: 'Delta Echo Foxtrot Inc' },
      ],
    });
    expect(resolveEntity(reader, 'Twin One', 'field').status).toBe('ambiguous');
    // 1 against 2/3: further apart than the margin.
    expect(keyOf('Kilo Lima')).toBe('sec:cik:0000000008');
  });

  it('accepts a score of exactly the minimum and nothing below it', () => {
    // Three words of a seven-word name score exactly 0.6; two of them score 4/9.
    expect(keyOf('Oscar Papa Quebec')).toBe('sec:cik:0000000010');
    expect(resolveEntity(reader, 'Oscar Papa', 'field')).toEqual({
      status: 'outside',
      nearNames: [
        { key: 'sec:cik:0000000010', name: 'Oscar Papa Quebec Romeo Sierra Tango Uniform Inc' },
      ],
    });
    // One word of a three-word name scores 0.5: a lone word never names a longer name.
    expect(resolveEntity(reader, 'Hospitality', 'field').status).toBe('outside');
  });

  it('returns every holder of a shared ticker as ambiguous', () => {
    const resolved = resolveEntity(reader, 'TWN', 'field');
    expect(resolved.status).toBe('ambiguous');
  });

  it('lists at most five near names that share a word, and nothing for no shared word', () => {
    const widgets = resolveEntity(reader, 'Widget Corporation of America', 'field');
    expect(widgets.status).toBe('outside');
    expect(widgets.status === 'outside' ? widgets.nearNames.length : 0).toBe(MAX_NEAR_NAMES);
    expect(resolveEntity(reader, 'Microsoft', 'field')).toEqual({
      status: 'outside',
      nearNames: [],
    });
    expect(resolveEntity(reader, 'Inc.', 'field')).toEqual({ status: 'outside', nearNames: [] });
  });

  it('in free text accepts only upper-case tickers and full names', () => {
    expect(keyOf('AAPL', 'exact')).toBe('sec:cik:0000000001');
    expect(keyOf('aapl', 'exact')).toBeUndefined();
    expect(keyOf('Apple Computer', 'exact')).toBe('sec:cik:0000000001');
    expect(keyOf('Apple Hospitality', 'exact')).toBeUndefined();
    expect(resolveEntity(reader, 'Twin One', 'exact').status).toBe('ambiguous');
  });
});

describe('a name absent from the corpus', () => {
  const alone = memoryStore();
  unwrap(alone.commit(batch([company('0000000001', 'Apple Inc.', ['AAPL'])])));
  const aloneReader = unwrap(alone.reader());
  afterAll(() => {
    alone.close();
  });

  it('is outside the corpus even when it shares a word with the only company held', () => {
    const apple = { key: 'sec:cik:0000000001', name: 'Apple Inc.' };
    for (const name of ['Apple Hospitality', 'Apple Bank', 'American Apple']) {
      expect(resolveEntity(aloneReader, name, 'field')).toEqual({
        status: 'outside',
        nearNames: [apple],
      });
    }
    expect(resolveEntity(aloneReader, 'apple', 'field').status).toBe('found');
  });
});
