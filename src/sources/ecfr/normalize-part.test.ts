import { describe, expect, it } from 'vitest';
import type { IsoDate } from '../../contracts/ids.ts';
import { parseIsoDate } from '../../core/date.ts';
import { ecfrFixture } from '../../../test/fixtures/ecfr/load.ts';
import { normalizePart, partFloor } from './normalize-part.ts';
import { parseTitles, parseVersions } from './parse-json.ts';
import type { TitlesList, VersionsList } from './types.ts';

function load(): { titles: TitlesList; part1026: VersionsList; part1010: VersionsList } {
  const titles = parseTitles(ecfrFixture('titles.json').bytes);
  const part1026 = parseVersions(ecfrFixture('versions-12-1026.json').bytes);
  const part1010 = parseVersions(ecfrFixture('versions-31-1010.json').bytes);
  if (!titles.ok || !part1026.ok || !part1010.ok) {
    throw new Error('fixtures do not parse');
  }
  return { titles: titles.value, part1026: part1026.value, part1010: part1010.value };
}

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

// The real titles.json as it would have read on an earlier day: every title up to date as of it.
function olderCopy(titles: TitlesList, date: IsoDate): TitlesList {
  return {
    ...titles,
    date,
    titles: titles.titles.map((t) => (t.upToDateAsOf === null ? t : { ...t, upToDateAsOf: date })),
  };
}

describe('normalizePart', () => {
  const { titles, part1026, part1010 } = load();

  it('reads the floor from the list itself, never a fixed date', () => {
    expect(partFloor(part1026)).toBe('2017-01-01');
    expect(partFloor(part1010)).toBe('2016-12-23');
    expect(partFloor({ ...part1010, rows: [] })).toBeUndefined();
  });

  it('describes the part as a regulation entity as of the title up_to_date_as_of at midnight UTC', () => {
    const result = normalizePart(part1010, [titles]);
    expect(result.ok && result.value.entities).toEqual([
      {
        key: 'ecfr:31:1010',
        kind: 'regulation',
        name: '31 CFR Part 1010',
        tickers: [],
        formerNames: [],
        attrs: [],
        asOf: '2026-11-27T00:00:00.000Z',
      },
    ]);
  });

  it('states membership and coverage from the floor to up_to_date_as_of', () => {
    const result = normalizePart(part1026, [titles]);
    expect(result.ok && result.value.coverage).toEqual([
      {
        scope: 'ecfr:12:1026',
        kind: 'member',
        from: null,
        to: null,
        detail: [],
        asOf: '2026-11-27T00:00:00.000Z',
      },
      {
        scope: 'ecfr:12:1026',
        kind: 'ecfr_part',
        from: '2017-01-01',
        to: '2026-11-27',
        detail: [],
        asOf: '2026-11-27T00:00:00.000Z',
      },
    ]);
  });

  it('emits one entity and one coverage pair per distinct up_to_date_as_of, oldest first, in any order', () => {
    const older = olderCopy(titles, day('2026-11-20'));
    const both = normalizePart(part1026, [titles, older, { ...older }]);
    expect(both).toEqual(normalizePart(part1026, [older, titles]));
    if (!both.ok) {
      throw new Error(both.error.message);
    }
    expect(both.value.entities.map((e) => e.asOf)).toEqual([
      '2026-11-20T00:00:00.000Z',
      '2026-11-27T00:00:00.000Z',
    ]);
    expect(both.value.coverage.map((c) => [c.kind, c.from, c.to])).toEqual([
      ['member', null, null],
      ['ecfr_part', '2017-01-01', '2026-11-20'],
      ['member', null, null],
      ['ecfr_part', '2017-01-01', '2026-11-27'],
    ]);
    // The drafts of one copy are a subset of the drafts of both.
    const one = normalizePart(part1026, [older]);
    if (!one.ok) {
      throw new Error(one.error.message);
    }
    expect(both.value.entities).toEqual(expect.arrayContaining([...one.value.entities]));
    expect(both.value.coverage).toEqual(expect.arrayContaining([...one.value.coverage]));
  });

  it('ignores copies that report an import, and refuses only when every copy does', () => {
    const importing = { ...olderCopy(titles, day('2026-11-28')), importInProgress: true };
    expect(normalizePart(part1026, [titles, importing])).toEqual(normalizePart(part1026, [titles]));
    const result = normalizePart(part1026, [importing]);
    expect(!result.ok && result.error.code).toBe('E_ECFR_IMPORT_IN_PROGRESS');
    const none = normalizePart(part1026, []);
    expect(!none.ok && none.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
  });

  it('refuses a part whose title is missing or has no up_to_date_as_of, or an empty list', () => {
    const missing = normalizePart(part1026, [
      { ...titles, titles: titles.titles.filter((t) => t.number !== 12) },
    ]);
    expect(!missing.ok && missing.error.code).toBe('E_SOURCE_SHAPE');
    const empty = normalizePart({ ...part1026, rows: [] }, [titles]);
    expect(!empty.ok && empty.error.code).toBe('E_SOURCE_SHAPE');
  });
});
