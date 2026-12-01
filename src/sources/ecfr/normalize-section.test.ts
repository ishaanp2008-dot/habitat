import { describe, expect, it } from 'vitest';
import type { IsoDate } from '../../contracts/ids.ts';
import { addDays, parseIsoDate } from '../../core/date.ts';
import { ecfrFixture, ecfrManifest } from '../../../test/fixtures/ecfr/load.ts';
import { sectionCursor } from './keys.ts';
import { normalizeSection, type SectionVersion } from './normalize-section.ts';
import { parseVersions } from './parse-json.ts';
import { parseSectionXml } from './parse-xml.ts';
import { passageInForce, validTo } from './passage-at.ts';
import type { SectionText, VersionRow, VersionsList } from './types.ts';

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

function list(name: string): VersionsList {
  const parsed = parseVersions(ecfrFixture(name).bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function text(bytes: Uint8Array, identifier: string): SectionText {
  const parsed = parseSectionXml(bytes, identifier);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function rowsOf(versions: VersionsList, identifier: string): readonly VersionRow[] {
  return versions.rows.filter((row) => row.identifier === identifier);
}

// Every committed text of a section, keyed by the cursor of the version it shows.
function fixtureTexts(identifier: string): Map<string, SectionText> {
  const texts = new Map<string, SectionText>();
  for (const file of ecfrManifest().files) {
    if (file.name.includes(`-${identifier}-`)) {
      texts.set(file.cursor, text(ecfrFixture(file.name).bytes, identifier));
    }
  }
  return texts;
}

function normalized(
  rows: readonly VersionRow[],
  texts: ReadonlyMap<string, SectionText>,
  floor: IsoDate,
): readonly SectionVersion[] {
  const result = normalizeSection(rows, texts, floor);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const part1026 = list('versions-12-1026.json');
const part1010 = list('versions-31-1010.json');
const floor1026 = day('2017-01-01');
const floor1010 = day('2016-12-23');

describe('normalizeSection on the real 12 CFR 1026.43 versions', () => {
  const versions = normalized(rowsOf(part1026, '1026.43'), fixtureTexts('1026.43'), floor1026);
  const passages = versions.map((version) => version.passage);

  it('emits one passage per version, valid from the amendment date and known from its issue date', () => {
    expect(
      passages.map((p) => [p.path, p.validFrom, p.knownFrom, p.removed, p.validFromIsFloor]),
    ).toEqual([
      ['12 CFR 1026.43', '2017-01-01', '2017-01-01', false, true],
      ['12 CFR 1026.43', '2021-02-05', '2021-02-05', false, false],
      ['12 CFR 1026.43', '2021-03-01', '2021-03-01', false, false],
    ]);
    expect(passages[0]?.entity).toBe('ecfr:12:1026');
    expect(new Set(passages.map((p) => p.text)).size).toBe(3);
  });

  it('gives intervals that meet exactly and never overlap: one version in force each day', () => {
    const [floor, first, second] = passages;
    if (floor === undefined || first === undefined || second === undefined) {
      throw new Error('expected three passages');
    }
    expect(validTo(passages, floor, 'latest')).toBe(first.validFrom);
    expect(validTo(passages, first, 'latest')).toBe(second.validFrom);
    expect(validTo(passages, second, 'latest')).toBeNull();
    for (let d = day('2017-01-01'); d <= day('2021-03-31'); d = addDays(d, 1)) {
      const inForce = passages.filter(
        (p) => p.validFrom <= d && (validTo(passages, p, 'latest') ?? '9999-12-31') > d,
      );
      expect(inForce).toHaveLength(1);
      expect(passageInForce(passages, d, 'latest')).toBe(inForce[0]);
    }
    expect(passageInForce(passages, day('2018-01-01'), 'latest')).toBe(floor);
    expect(passageInForce(passages, day('2021-02-28'), 'latest')).toBe(first);
    expect(passageInForce(passages, day('2021-03-01'), 'latest')).toBe(second);
    expect(passageInForce(passages, day('2021-03-01'), day('2021-02-28'))).toBe(first);
  });

  it('stores paragraphs that join back to the normalized text of each fetched XML', () => {
    for (const [cursor, fetched] of fixtureTexts('1026.43')) {
      const version = versions.find(
        (v) => sectionCursor(v.passage.validFrom, v.passage.knownFrom) === cursor,
      );
      expect(version?.passage.heading).toBe(fetched.heading);
      expect(version?.passage.text.split('\n')).toEqual(fetched.paragraphs);
    }
  });

  it('derives chunks that cover every paragraph once, in order, within 350 estimated tokens', () => {
    for (const { passage, chunks } of versions) {
      const paragraphs = passage.text.split('\n');
      expect(chunks.every((chunk) => chunk.whole && chunk.tokens <= 350)).toBe(true);
      expect(chunks.map((chunk) => chunk.text).join('\n')).toBe(passage.text);
      expect(chunks[0]?.first).toBe(0);
      expect(chunks.at(-1)?.last).toBe(paragraphs.length - 1);
      chunks.slice(1).forEach((chunk, i) => {
        expect(chunk.first).toBe((chunks[i]?.last ?? -2) + 1);
      });
    }
  });
});

describe('normalizeSection rules', () => {
  const xml0228 = ecfrFixture('section-12-1026.43-2021-02-28.xml').bytes;
  const rows43 = rowsOf(part1026, '1026.43');
  const feb05 = rows43.find((row) => row.amendmentDate === '2021-02-05');
  if (feb05 === undefined) {
    throw new Error('fixture lost the 2021-02-05 row');
  }
  const withoutXrefs = new TextEncoder().encode(
    new TextDecoder().decode(xml0228).replace(/<XREF[^>]*>[^<]*<\/XREF>\n?/g, ''),
  );

  it('adds nothing for a reissue whose text is unchanged (real same-date reissue of 1026.10)', () => {
    const rows = rowsOf(part1026, '1026.10');
    expect(rows.map((row) => row.issueDate)).toEqual(['2017-01-01', '2023-03-29']);
    // The one real fetch, at the latest issue, is known from the earliest issue listed.
    const latestOnly = normalized(rows, fixtureTexts('1026.10'), floor1026);
    expect(
      latestOnly.map((v) => [v.passage.validFrom, v.passage.knownFrom, v.passage.validFromIsFloor]),
    ).toEqual([['2017-01-01', '2017-01-01', true]]);
    // A second observation, at the first issue with the same text, adds no version.
    const [only] = fixtureTexts('1026.10').values();
    if (only === undefined) {
      throw new Error('fixture lost 1026.10');
    }
    const both = new Map([...fixtureTexts('1026.10'), ['2017-01-01@2017-01-01', only]]);
    expect(normalized(rows, both, floor1026)).toEqual(latestOnly);
  });

  it('dates a removal from the first issue that lists it, and a reinstated text from the first issue that shows text', () => {
    // Constructed issue flags on the real rows of 1010.655: its 2020-08-10 amendment is first
    // issued with text and only later as a removal, or the other way round.
    const [kept, removal] = rowsOf(part1010, '1010.655');
    if (kept === undefined || removal === undefined) {
      throw new Error('fixture lost 1010.655');
    }
    const standIn: SectionText = {
      kind: 'section',
      identifier: '1010.655',
      heading: 'Stand-in heading',
      paragraphs: ['Stand-in text.'],
    };
    const later = day('2020-09-01');
    const removedLater = normalized(
      [kept, { ...removal, removed: false }, { ...removal, issueDate: later }],
      new Map([['2016-12-23@2016-12-30', standIn]]),
      floor1010,
    );
    expect(
      removedLater.map((v) => [v.passage.validFrom, v.passage.knownFrom, v.passage.removed]),
    ).toEqual([
      ['2016-12-23', '2016-12-30', false],
      ['2020-08-10', '2020-09-01', true],
    ]);
    const changed: SectionText = { ...standIn, paragraphs: ['Reinstated text.'] };
    const reinstated = normalized(
      [kept, removal, { ...removal, issueDate: later, removed: false }],
      new Map([
        ['2016-12-23@2016-12-30', standIn],
        ['2020-08-10@2020-09-01', changed],
      ]),
      floor1010,
    );
    expect(
      reinstated.map((v) => [v.passage.validFrom, v.passage.knownFrom, v.passage.text]),
    ).toEqual([
      ['2016-12-23', '2016-12-30', 'Stand-in text.'],
      ['2020-08-10', '2020-09-01', 'Reinstated text.'],
    ]);
  });

  it('dates knowledge from the issue date when it is later than the amendment date (real 1010.200)', () => {
    const versions = normalized(rowsOf(part1010, '1010.200'), fixtureTexts('1010.200'), floor1010);
    expect(
      versions.map((v) => [v.passage.validFrom, v.passage.knownFrom, v.passage.validFromIsFloor]),
    ).toEqual([['2016-12-23', '2016-12-30', true]]);
  });

  it('produces no new version for a later issue or a later amendment that differs only in XREF links', () => {
    expect(new TextDecoder().decode(withoutXrefs)).not.toContain('<XREF');
    // Constructed rows: the real 2021-02-05 row, plus a later issue of it and a later amendment
    // date, both fetched without the XREF elements.
    const reissue: VersionRow = { ...feb05, issueDate: day('2021-02-20'), substantive: false };
    const amendment: VersionRow = {
      ...feb05,
      amendmentDate: day('2021-02-25'),
      issueDate: day('2021-02-25'),
    };
    const texts = new Map([
      [sectionCursor(feb05.amendmentDate, feb05.issueDate), text(xml0228, '1026.43')],
      [sectionCursor(reissue.amendmentDate, reissue.issueDate), text(withoutXrefs, '1026.43')],
      [sectionCursor(amendment.amendmentDate, amendment.issueDate), text(withoutXrefs, '1026.43')],
    ]);
    const versions = normalized([feb05, reissue, amendment], texts, floor1026);
    expect(versions.map((v) => [v.passage.validFrom, v.passage.knownFrom])).toEqual([
      ['2021-02-05', '2021-02-05'],
    ]);
  });

  it('records a later issue that changes the text as known from that issue, for the same validity', () => {
    const reissue: VersionRow = { ...feb05, issueDate: day('2021-03-10') };
    const changed: SectionText = {
      ...text(xml0228, '1026.43'),
      heading: '§ 1026.43 Changed heading.',
    };
    const texts = new Map([
      [sectionCursor(feb05.amendmentDate, feb05.issueDate), text(xml0228, '1026.43')],
      [sectionCursor(reissue.amendmentDate, reissue.issueDate), changed],
    ]);
    const passages = normalized([feb05, reissue], texts, floor1026).map((v) => v.passage);
    expect(passages.map((p) => [p.validFrom, p.knownFrom, p.heading])).toEqual([
      [
        '2021-02-05',
        '2021-02-05',
        '§ 1026.43 Minimum standards for transactions secured by a dwelling.',
      ],
      ['2021-02-05', '2021-03-10', '§ 1026.43 Changed heading.'],
    ]);
    expect(passageInForce(passages, day('2021-02-06'), day('2021-03-01'))).toBe(passages[0]);
    expect(passageInForce(passages, day('2021-02-06'), 'latest')).toBe(passages[1]);
  });

  it('turns a removal into a tombstone (real rows of the removed 1010.655)', () => {
    const rows = rowsOf(part1010, '1010.655');
    expect(rows.map((row) => [row.amendmentDate, row.removed])).toEqual([
      ['2016-12-23', false],
      ['2020-08-10', true],
    ]);
    // The samples hold no text of 1010.655, so its 2016 text is a stand-in.
    const standIn: SectionText = {
      kind: 'section',
      identifier: '1010.655',
      heading: 'Stand-in heading',
      paragraphs: ['Stand-in text.'],
    };
    const versions = normalized(rows, new Map([['2016-12-23@2016-12-30', standIn]]), floor1010);
    expect(versions.map((v) => v.passage)).toEqual([
      {
        entity: 'ecfr:31:1010',
        path: '31 CFR 1010.655',
        heading: 'Stand-in heading',
        text: 'Stand-in text.',
        removed: false,
        validFrom: '2016-12-23',
        validFromIsFloor: true,
        knownFrom: '2016-12-30',
      },
      {
        entity: 'ecfr:31:1010',
        path: '31 CFR 1010.655',
        heading: '',
        text: '',
        removed: true,
        validFrom: '2020-08-10',
        validFromIsFloor: false,
        knownFrom: '2020-08-10',
      },
    ]);
    expect(versions[1]?.chunks).toEqual([]);
  });

  it('refuses a chain with an amendment date that has no fetched text, emitting nothing', () => {
    const result = normalizeSection(rowsOf(part1010, '1010.655'), new Map(), floor1010);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
  });

  it('refuses a text fetched at a cursor the list does not hold, or for another section', () => {
    const t = text(xml0228, '1026.43');
    const stray = normalizeSection([feb05], new Map([['2021-02-05@2021-02-06', t]]), floor1026);
    expect(!stray.ok && stray.error.code).toBe('E_SOURCE_SHAPE');
    const garbled = normalizeSection([feb05], new Map([['2021-02-05', t]]), floor1026);
    expect(!garbled.ok && garbled.error.code).toBe('E_SOURCE_SHAPE');
    const other = normalizeSection(
      [feb05],
      new Map([['2021-02-05@2021-02-05', { ...t, identifier: '1026.10' }]]),
      floor1026,
    );
    expect(!other.ok && other.error.message).toContain('is section 1026.10');
  });

  it('refuses text fetched for a removal, and a title outside the entity key range', () => {
    const rows = rowsOf(part1010, '1010.655');
    const standIn: SectionText = {
      kind: 'section',
      identifier: '1010.655',
      heading: 'Stand-in heading',
      paragraphs: ['Stand-in text.'],
    };
    const removal = normalizeSection(
      rows,
      new Map([
        ['2016-12-23@2016-12-30', standIn],
        ['2020-08-10@2020-08-10', standIn],
      ]),
      floor1010,
    );
    expect(!removal.ok && removal.error.message).toContain('text was fetched for the removal');
    const outOfRange = normalizeSection(
      [{ ...feb05, title: 100 }],
      new Map([['2021-02-05@2021-02-05', text(xml0228, '1026.43')]]),
      floor1026,
    );
    expect(!outOfRange.ok && outOfRange.error.code).toBe('E_SOURCE_SHAPE');
  });

  it('throws on rows that are not one section, which callers rule out', () => {
    expect(() => normalizeSection([], new Map(), floor1026)).toThrow(RangeError);
    const other: VersionRow = { ...feb05, identifier: '1026.10' };
    expect(() => normalizeSection([feb05, other], new Map(), floor1026)).toThrow(RangeError);
  });
});
