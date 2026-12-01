import { describe, expect, it } from 'vitest';
import { parseEntityKey, type IsoDate } from '../../contracts/ids.ts';
import type { PassageDraft } from '../../contracts/records.ts';
import { parseIsoDate } from '../../core/date.ts';
import { passageInForce, validTo } from './passage-at.ts';

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

const parsedKey = parseEntityKey('ecfr:12:1026');
if (!parsedKey.ok) {
  throw new Error('bad key');
}
const entity = parsedKey.value;

function version(
  validFrom: string,
  knownFrom: string,
  text: string,
  removed = false,
): PassageDraft {
  return {
    entity,
    path: '12 CFR 1026.1',
    heading: removed ? '' : 'H',
    text: removed ? '' : text,
    removed,
    validFrom: day(validFrom),
    validFromIsFloor: false,
    knownFrom: day(knownFrom),
  };
}

// A section amended in 2020, its 2018 text corrected by a reissue in 2021, then removed in 2022.
const original = version('2018-01-01', '2018-01-01', 'first');
const amended = version('2020-01-01', '2020-01-01', 'second');
const corrected = version('2018-01-01', '2021-06-01', 'first, corrected');
const removed = version('2022-01-01', '2022-01-01', '', true);
const all = [amended, removed, corrected, original];

describe('passageInForce', () => {
  it('takes the latest-known text of the latest validity on or before the date', () => {
    expect(passageInForce(all, day('2019-01-01'), 'latest')).toBe(corrected);
    expect(passageInForce(all, day('2019-01-01'), day('2021-01-01'))).toBe(original);
    expect(passageInForce(all, day('2020-06-01'), 'latest')).toBe(amended);
  });

  it('hides versions not yet known, and returns nothing before the first validity', () => {
    expect(passageInForce(all, day('2020-06-01'), day('2019-12-31'))).toBe(original);
    expect(passageInForce(all, day('2017-06-01'), 'latest')).toBeUndefined();
    expect(passageInForce(all, day('2019-01-01'), day('2017-12-31'))).toBeUndefined();
  });

  it('returns the tombstone itself once the section is removed', () => {
    expect(passageInForce(all, day('2023-01-01'), 'latest')).toBe(removed);
    expect(passageInForce(all, day('2023-01-01'), day('2021-12-31'))).toBe(amended);
  });
});

describe('validTo', () => {
  it('ends a version at the next validity known by then, or never', () => {
    expect(validTo(all, corrected, 'latest')).toBe('2020-01-01');
    expect(validTo(all, amended, 'latest')).toBe('2022-01-01');
    expect(validTo(all, amended, day('2021-12-31'))).toBeNull();
    expect(validTo(all, removed, 'latest')).toBeNull();
  });
});
