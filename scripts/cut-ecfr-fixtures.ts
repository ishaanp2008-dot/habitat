import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IsoDate } from '../src/contracts/ids.ts';
import { parseIsoDate } from '../src/core/date.ts';
import { sectionCursor } from '../src/sources/ecfr/keys.ts';
import { parseVersions } from '../src/sources/ecfr/parse-json.ts';
import { parseSectionXml } from '../src/sources/ecfr/parse-xml.ts';
import { ECFR_API, sectionUrl, TITLES_URL, versionsUrl } from '../src/sources/ecfr/plan.ts';
import type { VersionsList } from '../src/sources/ecfr/types.ts';

/** Bumped whenever the same samples would be cut into different fixture files. */
export const CUTTER_VERSION = 2;

/**
 * One committed eCFR fixture file, stored as `test/fixtures/ecfr/blobs/<sha256>`. `url` is the
 * request the source file answered. For a section, `cursor` names the version the response
 * shows (the amendment date in force on the requested date, at the greatest issue date listed for
 * it) and `planUrl` is the request the plan makes for that version. `replay` is false for a
 * section text kept only as a parser fixture: the cut versions lists keep no row of its section,
 * so no plan asks for it and the fixture corpus does not hold it.
 */
export interface EcfrFixtureFile {
  readonly name: string;
  readonly url: string;
  readonly planUrl: string;
  readonly cursor: string;
  readonly fetchedOn: IsoDate;
  readonly source: string;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly cut: string;
  readonly replay: boolean;
}

/** `test/fixtures/ecfr/MANIFEST.json`: every fixture file, sorted by name. */
export interface EcfrFixtureManifest {
  readonly cutterVersion: number;
  readonly files: readonly EcfrFixtureFile[];
}

/** The rows of one section a cut versions list keeps. */
export interface Keep {
  readonly identifier: string;
  /**
   * Only these amendment dates of the section; every row when absent. They must include the
   * section's first amendment date, so a cut section is never shown as created later than it was.
   */
  readonly dates?: readonly string[];
}

// Only sections whose first version the samples hold are kept, so no section appears to start
// after its part's coverage floor. 1010.100, 1010.230 and 1010.410 are left out of the lists for
// that reason; their 2026 texts stay as parser fixtures that no plan asks for. 1026.43 skips the
// amendments of 2020-10-26, 2020-12-28 and 2020-12-29 and everything after 2021-03-01, which the
// samples do not hold, so its reads are true only from 2017-01-01 to 2020-10-25 and from
// 2021-02-05 to 2021-11-01.
const versionCuts: readonly { readonly source: string; readonly keep: readonly Keep[] }[] = [
  {
    source: 'versions-12-1026.json',
    keep: [
      { identifier: '1026.43', dates: ['2017-01-01', '2021-02-05', '2021-03-01'] },
      { identifier: '1026.10' },
    ],
  },
  {
    source: 'versions-31-1010.json',
    keep: [
      { identifier: '1010.200' },
      { identifier: '1010.330' },
      { identifier: '1010.655' },
      { identifier: '1010.715' },
    ],
  },
];

// A whole single-section response, or one section element cut from a whole part's response.
const sectionCuts = [
  { source: 'probe-2017-01-01.out', part: false, identifier: '1026.43', on: '2017-01-01' },
  {
    source: 'full-12-1026.43-2021-02-28.xml',
    part: false,
    identifier: '1026.43',
    on: '2021-02-28',
  },
  {
    source: 'full-12-1026.43-2021-03-01.xml',
    part: false,
    identifier: '1026.43',
    on: '2021-03-01',
  },
  { source: 'full-12-1026-2026-11-01.xml', part: true, identifier: '1026.10', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.100', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.200', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.230', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.330', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.410', on: '2026-11-01' },
  { source: 'full-31-1010-2026-11-01.xml', part: true, identifier: '1010.715', on: '2026-11-01' },
] as const;

/** The lower-case hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function date(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(`not a date: ${text}`);
  }
  return parsed.value;
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The UTC day in the `Date:` line of saved response headers (`Date: Tue, 01 Dec 2026 18:48:27 GMT`). */
export function responseDay(headers: string): IsoDate {
  const match = /^Date: \w{3}, (\d{2}) (\w{3}) (\d{4}) \d{2}:\d{2}:\d{2} GMT\r?$/m.exec(headers);
  const month = months.indexOf(match?.[2] ?? '');
  if (match === null || month === -1) {
    throw new Error('saved headers have no Date line');
  }
  return date(`${match[3] ?? ''}-${String(month + 1).padStart(2, '0')}-${match[1] ?? ''}`);
}

/**
 * The exact bytes of the `DIV8` element of section `identifier` in a part's XML, from its start
 * tag through its end tag. Section elements do not nest, so the first end tag after the start
 * closes it. Throws when the section is not in the part.
 */
export function cutSectionElement(part: Uint8Array, identifier: string): Uint8Array {
  const buffer = Buffer.from(part);
  const start = buffer.indexOf(`<DIV8 N="${identifier}" TYPE="SECTION"`);
  const close = '</DIV8>';
  const end = start === -1 ? -1 : buffer.indexOf(close, start);
  if (end === -1) {
    throw new Error(`section ${identifier} is not in the part`);
  }
  return Uint8Array.from(buffer.subarray(start, end + close.length));
}

/**
 * A versions list with only the rows `keep` accepts, in their original order, and `result_count`
 * set to the number kept. Nothing else changes; the output is compact JSON, like the source.
 */
export function trimVersionsList(bytes: Uint8Array, keep: readonly Keep[]): Uint8Array {
  const json = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
    content_versions: { identifier: string; amendment_date: string }[];
    meta: { result_count: string };
  };
  const rows = json.content_versions.filter((row) =>
    keep.some(
      (entry) =>
        entry.identifier === row.identifier &&
        (entry.dates === undefined || entry.dates.includes(row.amendment_date)),
    ),
  );
  const meta = { ...json.meta, result_count: String(rows.length) };
  return new TextEncoder().encode(JSON.stringify({ ...json, content_versions: rows, meta }));
}

/**
 * The amendment and issue date of the version of `identifier` in force on `on`: its latest
 * amendment date on or before `on`, at the greatest issue date listed for that date. Throws when
 * none is in force, when it is a removal, or when an issue date falls after `on`, because then
 * which issue a response for `on` shows is unknown.
 */
export function inForceVersion(
  list: VersionsList,
  identifier: string,
  on: IsoDate,
): { readonly amendmentDate: IsoDate; readonly issueDate: IsoDate } {
  const rows = list.rows.filter((row) => row.identifier === identifier && row.amendmentDate <= on);
  const amendmentDate = rows
    .map((row) => row.amendmentDate)
    .sort()
    .at(-1);
  const current = rows.filter((row) => row.amendmentDate === amendmentDate);
  const issueDate = current
    .map((row) => row.issueDate)
    .sort()
    .at(-1);
  if (
    amendmentDate === undefined ||
    issueDate === undefined ||
    issueDate > on ||
    current.some((row) => row.removed)
  ) {
    throw new Error(`no unambiguous version of ${identifier} is in force on ${on}`);
  }
  return { amendmentDate, issueDate };
}

/**
 * Checks that a cut list cannot make a section look younger or less complete than its fixtures
 * allow. Each kept section must keep its first amendment date, and a section with any cut text
 * (`texts` maps a section to the amendment dates cut for it) must have a text for every kept
 * amendment date that is not a removal, or ingest would stop with `E_ECFR_INCOMPLETE_CHAIN`. A
 * section with no text at all is allowed: ingest never normalizes it, so it is not in the
 * snapshot. Throws naming the first section that fails.
 */
export function checkKeeps(
  list: VersionsList,
  keep: readonly Keep[],
  texts: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  for (const entry of keep) {
    const rows = list.rows.filter((row) => row.identifier === entry.identifier);
    const first = rows
      .map((row) => row.amendmentDate)
      .sort()
      .at(0);
    if (first === undefined) {
      throw new Error(`the versions list has no row of ${entry.identifier}`);
    }
    const kept = rows.filter(
      (row) => entry.dates === undefined || entry.dates.includes(row.amendmentDate),
    );
    if (!kept.some((row) => row.amendmentDate === first)) {
      throw new Error(`${entry.identifier} is cut without its first version, ${first}`);
    }
    const held = texts.get(entry.identifier);
    if (held === undefined) {
      continue;
    }
    for (const date of new Set(kept.map((row) => row.amendmentDate))) {
      const issues = kept.filter((row) => row.amendmentDate === date);
      const latest = issues
        .map((row) => row.issueDate)
        .sort()
        .at(-1);
      const removal = issues.some((row) => row.issueDate === latest && row.removed);
      if (!removal && !held.has(date)) {
        throw new Error(`${entry.identifier} keeps ${date} but no text of it is cut`);
      }
    }
  }
}

/**
 * Cuts every eCFR fixture from the saved samples, read by file name through `read`. Apart from
 * `read` it is pure: the same samples always give the same files and manifest. Every cut section
 * is checked to parse as the section it claims to be, and every cut list is checked with
 * `checkKeeps`.
 */
export function cutEcfrFixtures(read: (name: string) => Uint8Array): {
  readonly manifest: EcfrFixtureManifest;
  readonly blobs: ReadonlyMap<string, Uint8Array>;
} {
  const files: EcfrFixtureFile[] = [];
  const blobs = new Map<string, Uint8Array>();
  const lists = new Map<number, VersionsList>();
  const cutLists: { readonly list: VersionsList; readonly keep: readonly Keep[] }[] = [];
  const add = (
    file: Omit<EcfrFixtureFile, 'sha256' | 'sourceSha256' | 'fetchedOn'>,
    bytes: Uint8Array,
  ): void => {
    const sha256 = sha256Hex(bytes);
    blobs.set(sha256, bytes);
    const headers = Buffer.from(read(`${file.source}.headers`)).toString('utf8');
    const sourceSha256 = sha256Hex(read(file.source));
    files.push({ ...file, fetchedOn: responseDay(headers), sourceSha256, sha256 });
  };

  add(
    {
      name: 'titles.json',
      url: TITLES_URL,
      planUrl: TITLES_URL,
      cursor: '-',
      source: 'titles.json',
      cut: 'unchanged',
      replay: true,
    },
    read('titles.json'),
  );
  for (const { source, keep } of versionCuts) {
    const parsed = parseVersions(read(source));
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const list = parsed.value;
    lists.set(list.part, list);
    cutLists.push({ list, keep });
    const url = versionsUrl(list.title, list.part);
    const kept = keep.map((entry) =>
      entry.dates === undefined
        ? entry.identifier
        : `${entry.identifier} (${entry.dates.join(', ')})`,
    );
    add(
      {
        name: source,
        url,
        planUrl: url,
        cursor: '-',
        source,
        cut: `rows of ${kept.join(', ')}; result_count set to the rows kept`,
        replay: true,
      },
      trimVersionsList(read(source), keep),
    );
  }
  const texts = new Map<string, Set<string>>();
  for (const { source, part, identifier, on } of sectionCuts) {
    const list = lists.get(Number(identifier.split('.')[0]));
    if (list === undefined) {
      throw new Error(`no versions list for ${identifier}`);
    }
    const version = inForceVersion(list, identifier, date(on));
    texts.set(identifier, (texts.get(identifier) ?? new Set()).add(version.amendmentDate));
    const bytes = part ? cutSectionElement(read(source), identifier) : read(source);
    if (!parseSectionXml(bytes, identifier).ok) {
      throw new Error(`cut section ${identifier} does not parse`);
    }
    const title = String(list.title);
    add(
      {
        name: `section-${title}-${identifier}-${on}.xml`,
        url: part
          ? `${ECFR_API}/full/${on}/title-${title}.xml?part=${String(list.part)}`
          : sectionUrl(list.title, list.part, identifier, date(on)),
        planUrl: sectionUrl(list.title, list.part, identifier, version.amendmentDate),
        cursor: sectionCursor(version.amendmentDate, version.issueDate),
        source,
        cut: part ? `the DIV8 element of section ${identifier}` : 'unchanged',
        replay: versionCuts.some(({ keep }) =>
          keep.some((entry) => entry.identifier === identifier),
        ),
      },
      bytes,
    );
  }
  for (const { list, keep } of cutLists) {
    checkKeeps(list, keep, texts);
  }
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { manifest: { cutterVersion: CUTTER_VERSION, files }, blobs };
}

function main(): void {
  const root = path.resolve(import.meta.dirname, '..');
  const samples = path.join(root, '.data', 'samples', 'ecfr');
  const out = path.join(root, 'test', 'fixtures', 'ecfr');
  const blobDir = path.join(out, 'blobs');
  const { manifest, blobs } = cutEcfrFixtures((name) => readFileSync(path.join(samples, name)));
  mkdirSync(blobDir, { recursive: true });
  for (const name of readdirSync(blobDir)) {
    if (!blobs.has(name)) {
      rmSync(path.join(blobDir, name));
    }
  }
  for (const [sha256, bytes] of blobs) {
    writeFileSync(path.join(blobDir, sha256), bytes);
  }
  writeFileSync(path.join(out, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const total = [...blobs.values()].reduce((sum, bytes) => sum + bytes.length, 0);
  process.stdout.write(`${String(blobs.size)} eCFR fixture files, ${String(total)} bytes\n`);
}

if (import.meta.main) {
  main();
}
