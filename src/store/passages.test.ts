import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { IsoDate } from '../contracts/ids.ts';
import type { StoredPassage } from '../contracts/records.ts';
import { recordIdOf } from './identity.ts';
import { compareCitations, inForceRanges, keptVersions, selectPassage } from './passages.ts';
import { passage } from './testing.ts';

const date = (value: string): IsoDate => value as IsoDate;

function stored(
  validFrom: string,
  knownFrom: string,
  text: string,
  removed = false,
): StoredPassage {
  const draft = passage('99 CFR 1.1', validFrom, knownFrom, text, { removed });
  return { ...draft, id: recordIdOf({ kind: 'passage', record: draft }), seq: 1 };
}

describe('selectPassage', () => {
  const v1 = stored('2020-01-01', '2020-01-05', 'one');
  const v2 = stored('2021-01-01', '2021-01-03', 'two');
  const gone = stored('2022-01-01', '2022-01-01', '', true);
  const all = [v1, v2, gone];

  it('returns the version with the greatest validFrom on or before the valid date', () => {
    expect(selectPassage(all, date('2020-06-30'), 'latest')).toEqual({
      status: 'in_force',
      passage: v1,
      validTo: '2021-01-01',
    });
    expect(selectPassage(all, date('2021-01-01'), 'latest')).toMatchObject({ passage: v2 });
  });

  it('is not in force before the first version or after a tombstone, and lists the ranges', () => {
    const before = selectPassage(all, date('2019-12-31'), 'latest');
    const after = selectPassage(all, date('2023-01-01'), 'latest');
    const ranges = [{ from: '2020-01-01', to: '2022-01-01' }];
    expect(before).toEqual({ status: 'not_in_force', inForce: ranges });
    expect(after).toEqual({ status: 'not_in_force', inForce: ranges });
  });

  it('ignores versions known after the knowledge date, which ends that day', () => {
    expect(selectPassage(all, date('2021-06-01'), date('2021-01-02'))).toEqual({
      status: 'in_force',
      passage: v1,
      validTo: null,
    });
    expect(selectPassage(all, date('2021-06-01'), date('2021-01-03'))).toMatchObject({
      passage: v2,
      validTo: null,
    });
    expect(selectPassage(all, date('2020-06-01'), date('2020-01-04')).status).toBe('not_in_force');
  });

  it('takes the latest known reissue of one amendment date', () => {
    const corrected = stored('2021-01-01', '2021-02-01', 'two, corrected');
    const versions = [v1, v2, corrected];
    expect(selectPassage(versions, date('2021-06-01'), 'latest')).toMatchObject({
      passage: corrected,
    });
    expect(selectPassage(versions, date('2021-06-01'), date('2021-01-31'))).toMatchObject({
      passage: v2,
    });
  });
});

describe('inForceRanges', () => {
  it('merges ranges that meet and opens the last one', () => {
    const kept = keptVersions(
      [
        stored('2020-01-01', '2020-01-01', 'a'),
        stored('2020-06-01', '2020-06-01', 'b'),
        stored('2021-01-01', '2021-01-01', '', true),
        stored('2022-01-01', '2022-01-01', 'c'),
      ],
      'latest',
    );
    expect(inForceRanges(kept)).toEqual([
      { from: '2020-01-01', to: '2021-01-01' },
      { from: '2022-01-01', to: null },
    ]);
  });

  const days = ['2020-01-01', '2020-02-01', '2020-03-01', '2020-04-01', '2020-05-01'];
  const version = fc
    .record({
      valid: fc.constantFrom(...days),
      known: fc.constantFrom(...days),
      text: fc.constantFrom('a', 'b'),
      removed: fc.boolean(),
    })
    .map((v) => stored(v.valid, v.known, v.text, v.removed));

  it('never overlap, and every in-force read lies inside exactly one of them', () => {
    fc.assert(
      fc.property(fc.array(version, { maxLength: 8 }), fc.constantFrom(...days), (versions, at) => {
        const ranges = inForceRanges(keptVersions(versions, 'latest'));
        ranges.forEach((range, i) => {
          const next = ranges[i + 1];
          if (next !== undefined) {
            expect(range.to).not.toBeNull();
            expect((range.to ?? '') < next.from).toBe(true);
          }
        });
        const read = selectPassage(versions, date(at), 'latest');
        const inside = ranges.filter((r) => r.from <= at && (r.to === null || at < r.to));
        expect(inside).toHaveLength(read.status === 'in_force' ? 1 : 0);
      }),
    );
  });
});

describe('compareCitations', () => {
  it('orders section numbers as numbers', () => {
    const paths = ['12 CFR 1026.43', '12 CFR 1026.5', '12 CFR 1026.1', '12 CFR 1005.10'];
    expect([...paths].sort(compareCitations)).toEqual([
      '12 CFR 1005.10',
      '12 CFR 1026.1',
      '12 CFR 1026.5',
      '12 CFR 1026.43',
    ]);
  });

  it('is a total order that only calls equal strings equal', () => {
    const citation = fc.stringMatching(/^[0-9a-c. ]{0,8}$/);
    fc.assert(
      fc.property(citation, citation, (a, b) => {
        const ab = compareCitations(a, b);
        expect(Math.sign(ab) + Math.sign(compareCitations(b, a))).toBe(0);
        expect(ab === 0).toBe(a === b);
      }),
    );
    fc.assert(
      fc.property(fc.array(citation, { maxLength: 8 }), (list) => {
        const sorted = [...list].sort(compareCitations);
        sorted.forEach((a, i) => {
          sorted.slice(i + 1).forEach((b) => {
            expect(compareCitations(a, b)).toBeLessThanOrEqual(0);
          });
        });
      }),
    );
  });
});
