import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  parseRecordId,
  parseSha256Hex,
  type IsoDate,
  type RecordId,
  type Sha256Hex,
} from '../../contracts/ids.ts';
import { parseIsoDate } from '../../core/date.ts';
import type { PassageDraft } from '../../contracts/records.ts';
import type { Fetched, PlanItem } from '../../contracts/source.ts';
import type { EcfrFixtureFile } from '../../../scripts/cut-ecfr-fixtures.ts';
import { ecfrFixture, ecfrManifest } from '../../../test/fixtures/ecfr/load.ts';
import { createEcfrAdapter } from './adapter.ts';
import type { EcfrParsed } from './types.ts';

// A stand-in for the store's record encoder: any injective function of the draft will do here.
function passageId(draft: PassageDraft): RecordId {
  const id = parseRecordId(createHash('sha256').update(JSON.stringify(draft)).digest('hex'));
  if (!id.ok) {
    throw new Error('bad id');
  }
  return id.value;
}

const adapter = createEcfrAdapter({ passageId });

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

// The hash of a constructed titles.json copy, distinct from every committed blob.
const otherBlob = ((): Sha256Hex => {
  const parsed = parseSha256Hex('f'.repeat(64));
  if (!parsed.ok) {
    throw new Error('bad hash');
  }
  return parsed.value;
})();
const config = {
  parts: [
    { title: 12, part: 1026 },
    { title: 31, part: 1010 },
  ],
};

function fetchedFile(file: EcfrFixtureFile): Fetched<EcfrParsed> {
  const match = /^section-(\d+)-(.+)-\d{4}-\d{2}-\d{2}\.xml$/.exec(file.name);
  const item: PlanItem = {
    url: file.planUrl,
    cursor: file.cursor,
    unit: match === null ? null : `${match[1] ?? ''} CFR ${match[2] ?? ''}`,
  };
  const parsed = adapter.parse(item, ecfrFixture(file.name).bytes);
  const blob = parseSha256Hex(file.sha256);
  if (!parsed.ok || !blob.ok) {
    throw new Error(`${file.name} does not parse`);
  }
  return { item, blob: blob.value, parsed: parsed.value };
}

// Parser-only fixtures stand for sections the cut versions lists leave out; no plan asks for them.
function fetchAll(): Fetched<EcfrParsed>[] {
  return ecfrManifest()
    .files.filter((file) => file.replay)
    .map(fetchedFile);
}

const units = [
  '12 CFR 1026.10',
  '12 CFR 1026.43',
  '31 CFR 1010.200',
  '31 CFR 1010.330',
  '31 CFR 1010.715',
];

describe('the eCFR adapter over the committed fixtures', () => {
  const fetched = fetchAll();

  it('plans exactly the fetches the fixtures hold, plus the one text the samples lack', () => {
    const plan = adapter.plan(config, fetched);
    const held = new Set(fetched.map((f) => `${f.item.url} ${f.item.cursor}`));
    const missing = plan.filter((item) => !held.has(`${item.url} ${item.cursor}`));
    expect(missing).toEqual([
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/full/2016-12-23/title-31.xml?part=1010&section=1010.655',
        cursor: '2016-12-23@2016-12-30',
        unit: '31 CFR 1010.655',
      },
    ]);
  });

  it.each(units)('normalizes %s to its part, its passages and their numbered chunks', (unit) => {
    const result = adapter.normalize(unit, fetched);
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const { drafts, chunks, labels } = result.value;
    expect(labels).toEqual([]);
    expect(drafts.filter((d) => d.kind === 'entity')).toHaveLength(1);
    expect(drafts.filter((d) => d.kind === 'coverage').map((d) => d.record.kind)).toEqual([
      'member',
      'ecfr_part',
    ]);
    const passages = drafts.flatMap((d) => (d.kind === 'passage' ? [d.record] : []));
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.every((p) => p.path === unit)).toBe(true);
    for (const passage of passages) {
      const own = chunks.filter((chunk) => chunk.passage === passageId(passage));
      expect(own.map((chunk) => chunk.n)).toEqual(own.map((_, n) => n));
      expect(own.every((chunk) => chunk.heading === passage.heading)).toBe(true);
      // Paragraphs join with a newline and the pieces of a cut paragraph with a space, so the
      // chunks read in order give back the text once line breaks are read as spaces.
      const flat = (text: string): string => text.replaceAll('\n', ' ');
      expect(flat(own.map((chunk) => chunk.text).join(' '))).toBe(flat(passage.text));
    }
    expect(chunks).toHaveLength(
      new Set(chunks.map((chunk) => `${chunk.passage}:${String(chunk.n)}`)).size,
    );
  });

  it('gives the same output whatever order the fetched items arrive in', () => {
    const reversed = [...fetched].reverse();
    for (const unit of units) {
      expect(adapter.normalize(unit, reversed)).toEqual(adapter.normalize(unit, fetched));
    }
  });

  it('refuses the removed 1010.655, whose 2016 text the samples do not hold', () => {
    const result = adapter.normalize('31 CFR 1010.655', fetched);
    expect(!result.ok && result.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
  });

  it('refuses a section whose text is a parser fixture only, since no kept list row names it', () => {
    const parserOnly = ecfrManifest().files.filter((file) => !file.replay);
    expect(parserOnly.map((file) => file.name)).toEqual([
      'section-31-1010.100-2026-11-01.xml',
      'section-31-1010.230-2026-11-01.xml',
      'section-31-1010.410-2026-11-01.xml',
    ]);
    for (const file of parserOnly) {
      const text = fetchedFile(file);
      const result = adapter.normalize(text.item.unit ?? '', [...fetched, text]);
      expect(!result.ok && result.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
    }
  });

  it('refuses to normalize while titles.json reports an import in progress', () => {
    const importing = fetched.map((f) =>
      f.parsed.kind === 'titles' ? { ...f, parsed: { ...f.parsed, importInProgress: true } } : f,
    );
    const result = adapter.normalize('12 CFR 1026.43', importing);
    expect(!result.ok && result.error.code).toBe('E_ECFR_IMPORT_IN_PROGRESS');
  });

  it('ignores a titles.json that reports an import when another copy does not, whatever its date', () => {
    const titles = fetched.find((f) => f.parsed.kind === 'titles');
    if (titles?.parsed.kind !== 'titles') {
      throw new Error('fixtures lost titles.json');
    }
    for (const date of [titles.parsed.date, day('2026-11-28')]) {
      const importing = {
        ...titles,
        blob: otherBlob,
        parsed: { ...titles.parsed, date, importInProgress: true },
      };
      for (const unit of units) {
        expect(adapter.normalize(unit, [importing, ...fetched])).toEqual(
          adapter.normalize(unit, fetched),
        );
      }
    }
  });

  it('commits the same records from an older titles.json and then both copies as from both at once', () => {
    const titles = fetched.find((f) => f.parsed.kind === 'titles');
    if (titles?.parsed.kind !== 'titles') {
      throw new Error('fixtures lost titles.json');
    }
    const olderDate = day('2026-11-20');
    const older: Fetched<EcfrParsed> = {
      ...titles,
      blob: otherBlob,
      parsed: {
        ...titles.parsed,
        date: olderDate,
        titles: titles.parsed.titles.map((t) =>
          t.upToDateAsOf === null ? t : { ...t, upToDateAsOf: olderDate },
        ),
      },
    };
    const withoutNewer = fetched.filter((f) => f !== titles);
    const key = (draft: unknown): string => JSON.stringify(draft);
    for (const unit of units) {
      const first = adapter.normalize(unit, [older, ...withoutNewer]);
      const second = adapter.normalize(unit, [older, ...fetched]);
      const once = adapter.normalize(unit, [...fetched, older]);
      if (!first.ok || !second.ok || !once.ok) {
        throw new Error(`${unit} does not normalize`);
      }
      const split = new Set([...first.value.drafts, ...second.value.drafts].map(key));
      expect([...split].sort()).toEqual([...new Set(once.value.drafts.map(key))].sort());
      expect(
        once.value.drafts.flatMap((d) => (d.kind === 'entity' ? [d.record.asOf] : [])),
      ).toEqual(['2026-11-20T00:00:00.000Z', '2026-11-27T00:00:00.000Z']);
    }
  });

  it('refuses two fetches at one cursor that hold different text', () => {
    const doubled = fetched.flatMap((f) =>
      f.parsed.kind === 'section' && f.item.unit === '31 CFR 1010.200'
        ? [f, { ...f, parsed: { ...f.parsed, paragraphs: ['Different.'] } }]
        : [f],
    );
    const result = adapter.normalize('31 CFR 1010.200', doubled);
    expect(!result.ok && result.error.code).toBe('E_SOURCE_SHAPE');
  });

  it('parses only the URLs it plans, and checks a response is for the part or section asked for', () => {
    const list = ecfrFixture('versions-12-1026.json').bytes;
    const wrongPart = adapter.parse(
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/versions/title-12.json?part=1005',
        cursor: '-',
        unit: null,
      },
      list,
    );
    expect(!wrongPart.ok && wrongPart.error.code).toBe('E_SOURCE_SHAPE');
    const section = ecfrFixture('section-12-1026.10-2026-11-01.xml').bytes;
    const wrongSection = adapter.parse(
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/full/2017-01-01/title-12.xml?part=1026&section=1026.11',
        cursor: '-',
        unit: null,
      },
      section,
    );
    expect(!wrongSection.ok && wrongSection.error.code).toBe('E_SOURCE_SHAPE');
    const unknown = adapter.parse(
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/structure/2026-11-01/title-12.json',
        cursor: '-',
        unit: null,
      },
      list,
    );
    expect(!unknown.ok && unknown.error.code).toBe('E_BAD_INPUT');
    expect(adapter.id).toBe('ecfr');
    const foreign = adapter.parse(
      { url: 'https://example.org/titles.json', cursor: '-', unit: null },
      list,
    );
    expect(!foreign.ok && foreign.error.code).toBe('E_BAD_INPUT');
    const broken = adapter.parse(
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/versions/title-12.json?part=1026',
        cursor: '-',
        unit: null,
      },
      Uint8Array.of(0x5b),
    );
    expect(!broken.ok && broken.error.code).toBe('E_SOURCE_SHAPE');
    const badEscape = adapter.parse(
      {
        url: 'https://www.ecfr.gov/api/versioner/v1/full/2017-01-01/title-12.xml?part=1026&section=%E0',
        cursor: '-',
        unit: null,
      },
      section,
    );
    expect(!badEscape.ok && badEscape.error.code).toBe('E_BAD_INPUT');
  });

  it('needs titles.json, a versions list naming the unit and the title of its part', () => {
    const noTitles = fetched.filter((f) => f.parsed.kind !== 'titles');
    const withoutTitles = adapter.normalize('12 CFR 1026.43', noTitles);
    expect(!withoutTitles.ok && withoutTitles.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
    const unknown = adapter.normalize('12 CFR 1026.99', fetched);
    expect(!unknown.ok && unknown.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
    const noTitle12 = fetched.map((f) =>
      f.parsed.kind === 'titles'
        ? { ...f, parsed: { ...f.parsed, titles: f.parsed.titles.filter((t) => t.number !== 12) } }
        : f,
    );
    const result = adapter.normalize('12 CFR 1026.43', noTitle12);
    expect(!result.ok && result.error.code).toBe('E_SOURCE_SHAPE');
  });
});
