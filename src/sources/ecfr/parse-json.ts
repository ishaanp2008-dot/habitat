import type { HabitatError } from '../../contracts/errors.ts';
import type { IsoDate } from '../../contracts/ids.ts';
import { parseIsoDate } from '../../core/date.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { readShape, shapeError, ShapeFailure } from './shape.ts';
import type { TitleInfo, TitlesList, VersionRow, VersionsList } from './types.ts';

type Json = unknown;

function object(value: Json, path: string, keys: readonly string[]): Record<string, Json> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ShapeFailure(path, 'expected an object');
  }
  const record = value as Record<string, Json>;
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new ShapeFailure(path, `expected exactly the keys ${expected.join(', ')}`);
  }
  return record;
}

function array(value: Json, path: string): readonly Json[] {
  if (!Array.isArray(value)) {
    throw new ShapeFailure(path, 'expected an array');
  }
  return value as readonly Json[];
}

function string(value: Json, path: string): string {
  if (typeof value !== 'string') {
    throw new ShapeFailure(path, 'expected a string');
  }
  return value;
}

function boolean(value: Json, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ShapeFailure(path, 'expected a boolean');
  }
  return value;
}

function date(value: Json, path: string): IsoDate {
  const parsed = parseIsoDate(string(value, path));
  if (!parsed.ok) {
    throw new ShapeFailure(path, 'expected a YYYY-MM-DD date');
  }
  return parsed.value;
}

function nullableDate(value: Json, path: string): IsoDate | null {
  return value === null ? null : date(value, path);
}

function positiveInteger(value: Json, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ShapeFailure(path, 'expected a positive integer');
  }
  return value;
}

// Titles and parts are written as decimal strings in the versions list.
function numberString(value: Json, path: string): number {
  const text = string(value, path);
  if (!/^[1-9]\d{0,5}$/.test(text)) {
    throw new ShapeFailure(path, 'expected a positive integer without leading zeros');
  }
  return Number(text);
}

function parseText(bytes: Uint8Array, document: string): Result<Json, HabitatError> {
  try {
    return ok(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Json);
  } catch {
    return err(shapeError(document, '$', 'not UTF-8 JSON'));
  }
}

function readTitle(value: Json, path: string): TitleInfo {
  const title = object(value, path, [
    'number',
    'name',
    'latest_amended_on',
    'latest_issue_date',
    'up_to_date_as_of',
    'reserved',
  ]);
  const reserved = boolean(title.reserved, `${path}.reserved`);
  const read = reserved ? nullableDate : date;
  return {
    number: positiveInteger(title.number, `${path}.number`),
    name: string(title.name, `${path}.name`),
    latestAmendedOn: read(title.latest_amended_on, `${path}.latest_amended_on`),
    latestIssueDate: read(title.latest_issue_date, `${path}.latest_issue_date`),
    upToDateAsOf: read(title.up_to_date_as_of, `${path}.up_to_date_as_of`),
    reserved,
  };
}

/**
 * Parses `titles.json`. Strict: every object must have exactly the known keys, dates must be real
 * `YYYY-MM-DD` days (null only on a reserved title), and title numbers must be unique. Anything
 * else is `E_SOURCE_SHAPE` with the JSON path that failed.
 */
export function parseTitles(bytes: Uint8Array): Result<TitlesList, HabitatError> {
  const document = 'eCFR titles.json';
  const json = parseText(bytes, document);
  if (!json.ok) {
    return json;
  }
  return readShape(document, () => {
    const root = object(json.value, '$', ['titles', 'meta']);
    const meta = object(root.meta, '$.meta', ['date', 'import_in_progress']);
    const titles = array(root.titles, '$.titles').map((title, i) =>
      readTitle(title, `$.titles[${String(i)}]`),
    );
    const numbers = new Set(titles.map((title) => title.number));
    if (numbers.size !== titles.length) {
      throw new ShapeFailure('$.titles', 'a title number appears twice');
    }
    return {
      kind: 'titles',
      date: date(meta.date, '$.meta.date'),
      importInProgress: boolean(meta.import_in_progress, '$.meta.import_in_progress'),
      titles,
    } satisfies TitlesList;
  });
}

const rowKeys = [
  'date',
  'amendment_date',
  'issue_date',
  'identifier',
  'name',
  'part',
  'substantive',
  'removed',
  'subpart',
  'title',
  'type',
] as const;

function readRow(value: Json, path: string, title: number, part: number): VersionRow {
  const row = object(value, path, rowKeys);
  const amendmentDate = date(row.amendment_date, `${path}.amendment_date`);
  if (date(row.date, `${path}.date`) !== amendmentDate) {
    throw new ShapeFailure(`${path}.date`, 'expected date to equal amendment_date');
  }
  if (numberString(row.title, `${path}.title`) !== title) {
    throw new ShapeFailure(`${path}.title`, 'expected the title of the list');
  }
  if (numberString(row.part, `${path}.part`) !== part) {
    throw new ShapeFailure(`${path}.part`, 'expected the part of the list');
  }
  const type = string(row.type, `${path}.type`);
  if (type !== 'section' && type !== 'appendix') {
    throw new ShapeFailure(`${path}.type`, 'expected section or appendix');
  }
  const identifier = string(row.identifier, `${path}.identifier`);
  if (identifier === '' || identifier.trim() !== identifier) {
    throw new ShapeFailure(`${path}.identifier`, 'expected a non-empty trimmed identifier');
  }
  return {
    title,
    part,
    identifier,
    name: string(row.name, `${path}.name`),
    type,
    amendmentDate,
    issueDate: date(row.issue_date, `${path}.issue_date`),
    substantive: boolean(row.substantive, `${path}.substantive`),
    removed: boolean(row.removed, `${path}.removed`),
    subpart: row.subpart === null ? null : string(row.subpart, `${path}.subpart`),
  };
}

/**
 * Parses a part's versions list (`versions/title-{T}.json?part={P}`). Strict: exact keys on every
 * object, `date` equal to `amendment_date` on every row, every row in the list's title and part,
 * `result_count` equal to the number of rows, and no row listed twice. Anything else is
 * `E_SOURCE_SHAPE` with the JSON path that failed.
 */
export function parseVersions(bytes: Uint8Array): Result<VersionsList, HabitatError> {
  const document = 'eCFR versions list';
  const json = parseText(bytes, document);
  if (!json.ok) {
    return json;
  }
  return readShape(document, () => {
    const root = object(json.value, '$', ['content_versions', 'meta']);
    const meta = object(root.meta, '$.meta', [
      'title',
      'part',
      'result_count',
      'latest_amendment_date',
      'latest_issue_date',
    ]);
    const title = numberString(meta.title, '$.meta.title');
    const part = numberString(meta.part, '$.meta.part');
    const rows = array(root.content_versions, '$.content_versions').map((row, i) =>
      readRow(row, `$.content_versions[${String(i)}]`, title, part),
    );
    if (string(meta.result_count, '$.meta.result_count') !== String(rows.length)) {
      throw new ShapeFailure('$.meta.result_count', 'expected the number of rows');
    }
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const key = `${row.identifier}\u0000${row.amendmentDate}\u0000${row.issueDate}`;
      if (seen.has(key)) {
        throw new ShapeFailure(`$.content_versions[${String(i)}]`, 'a row is listed twice');
      }
      seen.add(key);
    });
    return {
      kind: 'versions',
      title,
      part,
      latestAmendmentDate: date(meta.latest_amendment_date, '$.meta.latest_amendment_date'),
      latestIssueDate: date(meta.latest_issue_date, '$.meta.latest_issue_date'),
      rows,
    } satisfies VersionsList;
  });
}
