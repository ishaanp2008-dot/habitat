import { describe, expect, it } from 'vitest';
import { ecfrFixture } from '../../../test/fixtures/ecfr/load.ts';
import { parseTitles, parseVersions } from './parse-json.ts';

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function versionsJson(): {
  content_versions: Record<string, unknown>[];
  meta: Record<string, unknown>;
} {
  return JSON.parse(new TextDecoder().decode(ecfrFixture('versions-12-1026.json').bytes)) as {
    content_versions: Record<string, unknown>[];
    meta: Record<string, unknown>;
  };
}

function messageOf(result: { ok: boolean; error?: { code: string; message: string } }): string {
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe('E_SOURCE_SHAPE');
  return result.error?.message ?? '';
}

describe('parseTitles', () => {
  it('reads the real titles.json: 50 titles, the import flag and title 12 dates', () => {
    const parsed = parseTitles(ecfrFixture('titles.json').bytes);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    expect(parsed.value.date).toBe('2026-11-27');
    expect(parsed.value.importInProgress).toBe(false);
    expect(parsed.value.titles).toHaveLength(50);
    expect(parsed.value.titles.find((title) => title.number === 12)).toEqual({
      number: 12,
      name: 'Banks and Banking',
      latestAmendedOn: '2026-11-25',
      latestIssueDate: '2026-11-25',
      upToDateAsOf: '2026-11-27',
      reserved: false,
    });
    expect(parsed.value.titles.find((title) => title.number === 35)?.upToDateAsOf).toBeNull();
  });

  it('rejects an unknown key, a null date on a title that is not reserved, and bad JSON, naming the path', () => {
    const meta = { date: '2026-11-27', import_in_progress: false };
    const title = {
      number: 1,
      name: 'x',
      latest_amended_on: '2026-01-01',
      latest_issue_date: '2026-01-01',
      up_to_date_as_of: '2026-01-01',
      reserved: false,
    };
    expect(messageOf(parseTitles(encode({ titles: [], meta: { ...meta, extra: 1 } })))).toContain(
      '$.meta',
    );
    expect(
      messageOf(parseTitles(encode({ titles: [{ ...title, up_to_date_as_of: null }], meta }))),
    ).toContain('$.titles[0].up_to_date_as_of');
    expect(messageOf(parseTitles(encode({ titles: [title, title], meta })))).toContain('$.titles');
    expect(messageOf(parseTitles(new TextEncoder().encode('{"titles":')))).toContain('$');
  });
});

describe('parseVersions', () => {
  it('reads the real 12 CFR 1026 list, keeping both rows of a date issued twice', () => {
    const parsed = parseVersions(ecfrFixture('versions-12-1026.json').bytes);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    expect(parsed.value.title).toBe(12);
    expect(parsed.value.part).toBe(1026);
    const reissued = parsed.value.rows.filter((row) => row.identifier === '1026.10');
    expect(reissued.map((row) => [row.amendmentDate, row.issueDate, row.substantive])).toEqual([
      ['2017-01-01', '2017-01-01', true],
      ['2017-01-01', '2023-03-29', false],
    ]);
  });

  it('rejects a date that differs from amendment_date, a wrong count, a repeated row and a row of another part', () => {
    const json = versionsJson();
    const first = json.content_versions[0] ?? {};
    const count = String(json.content_versions.length);
    expect(
      messageOf(
        parseVersions(
          encode({
            ...json,
            content_versions: [{ ...first, date: '2020-01-01' }, ...json.content_versions.slice(1)],
          }),
        ),
      ),
    ).toContain('$.content_versions[0].date');
    expect(
      messageOf(parseVersions(encode({ ...json, meta: { ...json.meta, result_count: '999' } }))),
    ).toContain('$.meta.result_count');
    expect(
      messageOf(
        parseVersions(
          encode({
            ...json,
            content_versions: [first, ...json.content_versions],
            meta: { ...json.meta, result_count: String(Number(count) + 1) },
          }),
        ),
      ),
    ).toContain('listed twice');
    expect(
      messageOf(
        parseVersions(
          encode({
            ...json,
            content_versions: [{ ...first, part: '1005' }, ...json.content_versions.slice(1)],
          }),
        ),
      ),
    ).toContain('$.content_versions[0].part');
    expect(
      messageOf(
        parseVersions(
          encode({
            ...json,
            content_versions: [{ ...first, type: 'subpart' }, ...json.content_versions.slice(1)],
          }),
        ),
      ),
    ).toContain('$.content_versions[0].type');
  });
});

describe('strict field types', () => {
  const titleMeta = { date: '2026-11-27', import_in_progress: false };
  const title = {
    number: 1,
    name: 'x',
    latest_amended_on: '2026-01-01',
    latest_issue_date: '2026-01-01',
    up_to_date_as_of: '2026-01-01',
    reserved: false,
  };

  it.each([
    [{ titles: {}, meta: titleMeta }, '$.titles: expected an array'],
    [{ titles: [null], meta: titleMeta }, '$.titles[0]: expected an object'],
    [
      { titles: [{ ...title, reserved: 'no' }], meta: titleMeta },
      '$.titles[0].reserved: expected a boolean',
    ],
    [
      { titles: [{ ...title, number: 0 }], meta: titleMeta },
      '$.titles[0].number: expected a positive integer',
    ],
    [{ titles: [{ ...title, name: 7 }], meta: titleMeta }, '$.titles[0].name: expected a string'],
    [
      { titles: [], meta: { ...titleMeta, date: '2026-02-30' } },
      '$.meta.date: expected a YYYY-MM-DD date',
    ],
  ])('rejects titles.json %j', (value, message) => {
    expect(messageOf(parseTitles(encode(value)))).toContain(message);
  });

  it.each([
    [
      { title: '012' },
      '$.content_versions[0].title: expected a positive integer without leading zeros',
    ],
    [{ title: '31' }, '$.content_versions[0].title: expected the title of the list'],
    [
      { identifier: ' 1026.10' },
      '$.content_versions[0].identifier: expected a non-empty trimmed identifier',
    ],
    [{ issue_date: '2017/01/01' }, '$.content_versions[0].issue_date: expected a YYYY-MM-DD date'],
    [{ subpart: 3 }, '$.content_versions[0].subpart: expected a string'],
  ])('rejects a versions row with %j', (change, message) => {
    const json = versionsJson();
    const rows = json.content_versions.map((row, i) => (i === 0 ? { ...row, ...change } : row));
    expect(messageOf(parseVersions(encode({ ...json, content_versions: rows })))).toContain(
      message,
    );
  });

  it('rejects a versions list that is not JSON', () => {
    expect(messageOf(parseVersions(Uint8Array.of(0x7b, 0xff)))).toContain('not UTF-8 JSON');
  });
});
