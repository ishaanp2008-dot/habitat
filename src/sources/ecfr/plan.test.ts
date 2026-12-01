import { describe, expect, it } from 'vitest';
import { parseSha256Hex, type IsoDate } from '../../contracts/ids.ts';
import type { Fetched } from '../../contracts/source.ts';
import { parseIsoDate } from '../../core/date.ts';
import { ecfrFixture } from '../../../test/fixtures/ecfr/load.ts';
import { parseSectionCursor, sectionCursor, sectionPath } from './keys.ts';
import { parseTitles, parseVersions } from './parse-json.ts';
import {
  currentTitles,
  currentVersions,
  planEcfr,
  refuseDuringImport,
  sectionFetches,
  sectionUrl,
  TITLES_URL,
  versionsUrl,
} from './plan.ts';
import type { EcfrParsed, TitlesList, VersionsList } from './types.ts';

function fetched(name: string, parsed: EcfrParsed): Fetched<EcfrParsed> {
  const { file } = ecfrFixture(name);
  const blob = parseSha256Hex(file.sha256);
  if (!blob.ok) {
    throw new Error('bad sha256');
  }
  return { item: { url: file.planUrl, cursor: file.cursor, unit: null }, blob: blob.value, parsed };
}

// The same item under a constructed blob hash made of one repeated hex digit.
function withBlob(item: Fetched<EcfrParsed>, digit: string): Fetched<EcfrParsed> {
  const blob = parseSha256Hex(digit.repeat(64));
  if (!blob.ok) {
    throw new Error('bad sha256');
  }
  return { ...item, blob: blob.value };
}

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

function titles(): TitlesList {
  const result = parseTitles(ecfrFixture('titles.json').bytes);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function versions(name: string): VersionsList {
  const result = parseVersions(ecfrFixture(name).bytes);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const part1026 = versions('versions-12-1026.json');
const part1010 = versions('versions-31-1010.json');

describe('eCFR URLs and cursors', () => {
  it('builds the URL patterns the source answers', () => {
    expect(TITLES_URL).toBe('https://www.ecfr.gov/api/versioner/v1/titles.json');
    expect(versionsUrl(12, 1026)).toBe(
      'https://www.ecfr.gov/api/versioner/v1/versions/title-12.json?part=1026',
    );
    expect(sectionUrl(12, 1026, '1026.43', part1026.latestAmendmentDate)).toBe(
      'https://www.ecfr.gov/api/versioner/v1/full/2026-03-01/title-12.xml?part=1026&section=1026.43',
    );
    expect(sectionPath(31, '1010.100')).toBe('31 CFR 1010.100');
  });

  it('reads back every cursor it writes and rejects anything else', () => {
    const row = part1026.rows[0];
    if (row === undefined) {
      throw new Error('empty fixture');
    }
    expect(parseSectionCursor(sectionCursor(row.amendmentDate, row.issueDate))).toEqual({
      amendmentDate: row.amendmentDate,
      issueDate: row.issueDate,
    });
    for (const bad of ['-', '2021-02-05', '2021-02-05@', '2021-02-30@2021-03-01', 'a@b@c']) {
      expect(parseSectionCursor(bad)).toBeUndefined();
    }
  });
});

describe('sectionFetches', () => {
  it('fetches a date issued twice once, at its latest issue date (real 1026.10 and 1010.330)', () => {
    const items = sectionFetches(part1026).filter((item) => item.unit === '12 CFR 1026.10');
    expect(items).toEqual([
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/full/2017-01-01/title-12.xml?part=1026&section=1026.10',
        cursor: '2017-01-01@2023-03-29',
        unit: '12 CFR 1026.10',
      },
    ]);
    expect(
      sectionFetches(part1010)
        .filter((item) => item.unit === '31 CFR 1010.330')
        .map((item) => item.cursor),
    ).toEqual(['2016-12-23@2023-04-10']);
  });

  it('fetches at the amendment date when the issue date is later (real 1010.200)', () => {
    const [item] = sectionFetches(part1010).filter((i) => i.unit === '31 CFR 1010.200');
    expect(item?.url).toContain('/full/2016-12-23/');
    expect(item?.cursor).toBe('2016-12-23@2016-12-30');
  });

  it('skips removals and appendices and keeps one item per section date, in list order', () => {
    const appendix = part1026.rows.map((row) => ({
      ...row,
      type: 'appendix' as const,
      identifier: `Appendix ${row.identifier}`,
    }));
    const items = sectionFetches({ ...part1010, rows: [...part1010.rows, ...appendix] });
    expect(items.some((item) => item.url.includes('Appendix'))).toBe(false);
    expect(
      items.filter((item) => item.unit === '31 CFR 1010.655').map((item) => item.cursor),
    ).toEqual(['2016-12-23@2016-12-30']);
    expect(items.map((item) => item.unit)).toEqual([
      '31 CFR 1010.100',
      '31 CFR 1010.200',
      '31 CFR 1010.230',
      '31 CFR 1010.330',
      '31 CFR 1010.410',
      '31 CFR 1010.655',
      '31 CFR 1010.715',
    ]);
    expect(sectionFetches(part1026).map((item) => [item.unit, item.cursor])).toEqual([
      ['12 CFR 1026.10', '2017-01-01@2023-03-29'],
      ['12 CFR 1026.43', '2021-02-05@2021-02-05'],
      ['12 CFR 1026.43', '2021-03-01@2021-03-01'],
    ]);
  });

  it('asks for a date again only when a new issue date appears for it', () => {
    const before = sectionFetches(part1026);
    const reissued = part1026.rows.find((row) => row.identifier === '1026.43');
    if (reissued === undefined) {
      throw new Error('fixture lost 1026.43');
    }
    const later = { ...reissued, issueDate: part1026.latestIssueDate, substantive: false };
    const after = sectionFetches({ ...part1026, rows: [...part1026.rows, later] });
    const keys = (items: typeof before): string[] =>
      items.map((item) => `${item.url} ${item.cursor}`);
    const added = keys(after).filter((key) => !keys(before).includes(key));
    expect(added).toEqual([
      `${sectionUrl(12, 1026, '1026.43', reissued.amendmentDate)} ${sectionCursor(reissued.amendmentDate, part1026.latestIssueDate)}`,
    ]);
  });
});

describe('planEcfr', () => {
  const config = {
    parts: [
      { title: 12, part: 1026 },
      { title: 31, part: 1010 },
      { title: 12, part: 1026 },
    ],
  };

  it('lists titles.json and the versions lists first, then the sections each fetched list names', () => {
    expect(planEcfr(config, [])).toEqual([
      { url: TITLES_URL, cursor: '-', unit: null },
      { url: versionsUrl(12, 1026), cursor: '-', unit: null },
      { url: versionsUrl(31, 1010), cursor: '-', unit: null },
    ]);
    const plan = planEcfr(config, [
      fetched('titles.json', titles()),
      fetched('versions-12-1026.json', part1026),
    ]);
    expect(plan.slice(3)).toEqual(sectionFetches(part1026));
    const keys = plan.map((item) => `${item.url} ${item.cursor}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('plans only titles.json while the source reports an import in progress, and refuses to proceed', () => {
    const importing = { ...titles(), importInProgress: true };
    const plan = planEcfr(config, [
      fetched('titles.json', importing),
      fetched('versions-12-1026.json', part1026),
    ]);
    expect(plan).toEqual([{ url: TITLES_URL, cursor: '-', unit: null }]);
    const refused = refuseDuringImport(importing);
    expect(!refused.ok && refused.error.code).toBe('E_ECFR_IMPORT_IN_PROGRESS');
    expect(refuseDuringImport(titles()).ok).toBe(true);
  });

  it('picks the newest titles.json whatever order the copies were fetched in', () => {
    // An older copy that still reports an import must not win over the newer one.
    const old = { ...titles(), date: day('2026-11-20'), importInProgress: true };
    const lists = [fetched('titles.json', titles()), withBlob(fetched('titles.json', old), 'f')];
    expect(currentTitles(lists)?.date).toBe('2026-11-27');
    expect(currentTitles([...lists].reverse())?.date).toBe('2026-11-27');
    // An import that ended within the day: the settled copy of that date wins in either order,
    // and the plan goes on past titles.json.
    const settled = fetched('titles.json', titles());
    const sameDay = [
      settled,
      withBlob(fetched('titles.json', { ...titles(), importInProgress: true }), 'f'),
    ];
    expect(currentTitles(sameDay)?.importInProgress).toBe(false);
    expect(currentTitles([...sameDay].reverse())?.importInProgress).toBe(false);
    const list = fetched('versions-12-1026.json', part1026);
    expect(planEcfr(config, [...sameDay, list])).toEqual(planEcfr(config, [settled, list]));
    // Two settled copies of one date: the greater blob hash decides, in either order.
    const twins = [
      withBlob(fetched('titles.json', titles()), '0'),
      withBlob(fetched('titles.json', { ...titles(), titles: [] }), 'f'),
    ];
    expect(currentTitles(twins)?.titles).toEqual([]);
    expect(currentTitles([...twins].reverse())?.titles).toEqual([]);
    expect(currentTitles([])).toBeUndefined();
  });

  it('applies the versions list with the greatest issue date, then amendment date, then blob hash', () => {
    const part = { title: 12, part: 1026 };
    const older = { ...part1026, latestIssueDate: day('2026-02-27'), rows: part1026.rows.slice(1) };
    const both = [
      withBlob(fetched('versions-12-1026.json', older), 'f'),
      withBlob(fetched('versions-12-1026.json', part1026), '0'),
    ];
    expect(currentVersions(both, part)).toBe(part1026);
    expect(currentVersions([...both].reverse(), part)).toBe(part1026);
    expect(currentVersions(both, { title: 31, part: 1010 })).toBeUndefined();
    // More rows do not outrank a later amendment date.
    const earlierAmendment = {
      ...part1026,
      latestAmendmentDate: day('2026-02-01'),
      rows: [...part1026.rows, ...part1026.rows],
    };
    const sameIssue = [
      withBlob(fetched('versions-12-1026.json', earlierAmendment), 'f'),
      withBlob(fetched('versions-12-1026.json', part1026), '0'),
    ];
    expect(currentVersions(sameIssue, part)).toBe(part1026);
    expect(currentVersions([...sameIssue].reverse(), part)).toBe(part1026);
    // Equal dates: the greater blob hash decides.
    const fewer = { ...part1026, rows: part1026.rows.slice(1) };
    const twins = [
      withBlob(fetched('versions-12-1026.json', part1026), '0'),
      withBlob(fetched('versions-12-1026.json', fewer), 'f'),
    ];
    expect(currentVersions(twins, part)).toBe(fewer);
    expect(currentVersions([...twins].reverse(), part)).toBe(fewer);
  });
});
