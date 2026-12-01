import type { HabitatError } from '../../contracts/errors.ts';
import {
  parseAccession,
  parseConceptId,
  type Accession,
  type ConceptId,
  type Decimal,
} from '../../contracts/ids.ts';
import {
  parseIsoDate,
  parseIsoTimestamp,
  type IsoDate,
  type IsoTimestamp,
} from '../../core/date.ts';
import { ExactNumber, parseJsonExact, type JsonExact } from '../../core/json-exact.ts';
import { err, ok, type Result } from '../../core/result.ts';

/** A source file that does not have the expected shape. `path` names the first value that failed. */
export interface SecShapeError extends HabitatError {
  readonly code: 'E_SOURCE_SHAPE';
  readonly path: string;
}

/** One companyfacts array element, `frame` dropped. Dates are inclusive; `start <= end` holds. */
export interface FactRow {
  readonly start: IsoDate | null;
  readonly end: IsoDate;
  /** The exact canonical decimal of the `val` token; it never passed through a float. */
  readonly val: Decimal;
  readonly accn: Accession;
  readonly fy: number | null;
  readonly fp: string | null;
  readonly form: string;
  readonly filed: IsoDate;
}

/** The rows of one concept in one unit. */
export interface FactUnit {
  readonly unit: string;
  readonly rows: readonly FactRow[];
}

/** One concept of a companyfacts file with its rows, units in file order. */
export interface FactConcept {
  readonly concept: ConceptId;
  readonly label: string | null;
  readonly description: string | null;
  readonly units: readonly FactUnit[];
}

/** A parsed `api/xbrl/companyfacts/CIK##########.json`. */
export interface CompanyFacts {
  /** Ten digits with leading zeros. */
  readonly cik: string;
  readonly entityName: string;
  readonly concepts: readonly FactConcept[];
}

/** One row of a submissions filing table, the columns Habitat reads. */
export interface SubmissionRow {
  readonly accession: Accession;
  readonly filingDate: IsoDate;
  /** Null where the source gives an empty report date. */
  readonly reportDate: IsoDate | null;
  /** `acceptanceDateTime`, read as UTC as written. */
  readonly accepted: IsoTimestamp;
  readonly form: string;
}

/** A parsed `submissions/CIK##########.json`: the company and its most recent filings. */
export interface Submissions {
  readonly cik: string;
  readonly name: string;
  readonly tickers: readonly string[];
  readonly exchanges: readonly string[];
  readonly sic: string | null;
  /** `MMDD`, or null when the source gives none. */
  readonly fiscalYearEnd: string | null;
  readonly formerNames: readonly string[];
  readonly filings: readonly SubmissionRow[];
  /** File names of the older filing pages, `CIK0000320193-submissions-001.json`. */
  readonly olderPages: readonly string[];
}

/** A parsed older submissions page: a filing table at the top level. */
export interface SubmissionsPage {
  readonly filings: readonly SubmissionRow[];
}

/** The file name pattern of an older submissions page. */
export const SUBMISSIONS_PAGE_NAME = /^CIK\d{10}-submissions-\d{3}\.json$/;

type JsonObject = Readonly<Record<string, JsonExact>>;

// A parse walks deep structures and stops at the first bad value; the fault unwinds to the
// exported boundary, which returns it as an error value.
class ShapeFault extends Error {
  readonly path: string;
  readonly expected: string;
  constructor(path: string, expected: string) {
    super(`${path}: expected ${expected}`);
    this.path = path;
    this.expected = expected;
  }
}

function fail(path: string, expected: string): never {
  throw new ShapeFault(path, expected);
}

function isObject(value: JsonExact | undefined): value is JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof ExactNumber)
  );
}

function object(value: JsonExact | undefined, path: string): JsonObject {
  return isObject(value) ? value : fail(path, 'an object');
}

function array(value: JsonExact | undefined, path: string): readonly JsonExact[] {
  return Array.isArray(value) ? (value as readonly JsonExact[]) : fail(path, 'an array');
}

function string(value: JsonExact | undefined, path: string): string {
  return typeof value === 'string' ? value : fail(path, 'a string');
}

function nonEmpty(value: JsonExact | undefined, path: string): string {
  const text = string(value, path);
  return text === '' ? fail(path, 'a non-empty string') : text;
}

function optionalString(value: JsonExact | undefined, path: string): string | null {
  return value === null ? null : string(value, path);
}

function date(value: JsonExact | undefined, path: string): IsoDate {
  const parsed = parseIsoDate(string(value, path));
  return parsed.ok ? parsed.value : fail(path, 'a YYYY-MM-DD date');
}

function accession(value: JsonExact | undefined, path: string): Accession {
  const parsed = parseAccession(string(value, path));
  return parsed.ok ? parsed.value : fail(path, 'an accession number');
}

function exactDecimal(value: JsonExact | undefined, path: string): Decimal {
  if (!(value instanceof ExactNumber)) {
    return fail(path, 'a number');
  }
  const parsed = value.toDecimal();
  return parsed.ok ? parsed.value : fail(path, 'a number within the decimal digit limit');
}

function cik(value: JsonExact | undefined, path: string): string {
  const text = value instanceof ExactNumber ? value.source : string(value, path);
  return /^\d{1,10}$/.test(text) ? text.padStart(10, '0') : fail(path, 'a CIK of 1 to 10 digits');
}

function onlyKeys(value: JsonObject, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, 'no such field');
    }
  }
}

const rowKeys = ['start', 'end', 'val', 'accn', 'fy', 'fp', 'form', 'filed', 'frame'];

function factRow(value: JsonExact | undefined, path: string): FactRow {
  const row = object(value, path);
  onlyKeys(row, rowKeys, path);
  const start = row.start === undefined ? null : date(row.start, `${path}.start`);
  const end = date(row.end, `${path}.end`);
  if (start !== null && start > end) {
    fail(`${path}.start`, 'a start on or before the end');
  }
  if (row.frame !== undefined) {
    string(row.frame, `${path}.frame`);
  }
  let fy: number | null = null;
  if (row.fy !== null) {
    const token = row.fy instanceof ExactNumber ? row.fy.source : fail(`${path}.fy`, 'a year');
    fy = /^[1-9]\d{3}$/.test(token) ? Number(token) : fail(`${path}.fy`, 'a four-digit year');
  }
  return {
    start,
    end,
    val: exactDecimal(row.val, `${path}.val`),
    accn: accession(row.accn, `${path}.accn`),
    fy,
    fp: optionalString(row.fp, `${path}.fp`),
    form: nonEmpty(row.form, `${path}.form`),
    filed: date(row.filed, `${path}.filed`),
  };
}

function factConcept(taxonomy: string, tag: string, value: JsonExact, path: string): FactConcept {
  const body = object(value, path);
  onlyKeys(body, ['label', 'description', 'units'], path);
  const id = parseConceptId(`${taxonomy}:${tag}`);
  if (!id.ok) {
    fail(path, 'a taxonomy:Tag concept name');
  }
  const units = Object.entries(object(body.units, `${path}.units`)).map(([unit, rows]) => {
    const unitPath = `${path}.units.${unit}`;
    if (unit === '') {
      fail(unitPath, 'a non-empty unit');
    }
    return {
      unit,
      rows: array(rows, unitPath).map((row, i) => factRow(row, `${unitPath}[${String(i)}]`)),
    };
  });
  return {
    concept: id.value,
    label: optionalString(body.label, `${path}.label`),
    description: optionalString(body.description, `${path}.description`),
    units,
  };
}

function guard<T>(text: string, read: (root: JsonExact) => T): Result<T, SecShapeError> {
  const parsed = parseJsonExact(text);
  if (!parsed.ok) {
    return err({
      code: 'E_SOURCE_SHAPE',
      path: '$',
      message: `E_SOURCE_SHAPE: $: not JSON (${parsed.error.message})`,
    });
  }
  try {
    return ok(read(parsed.value));
  } catch (fault) {
    if (fault instanceof ShapeFault) {
      return err({
        code: 'E_SOURCE_SHAPE',
        path: fault.path,
        message: `E_SOURCE_SHAPE: ${fault.path}: expected ${fault.expected}`,
      });
    }
    throw fault;
  }
}

/**
 * Reads a companyfacts file strictly: every field of the file, a concept and a fact row must be
 * one the SEC documents, with its type, so an unknown shape is an error naming its path, never a
 * skipped row. Every `val` is kept as its exact decimal; `frame` is checked and dropped.
 */
export function parseCompanyFacts(text: string): Result<CompanyFacts, SecShapeError> {
  return guard(text, (root) => {
    const file = object(root, '$');
    onlyKeys(file, ['cik', 'entityName', 'facts'], '$');
    const concepts: FactConcept[] = [];
    for (const [taxonomy, tags] of Object.entries(object(file.facts, '$.facts'))) {
      for (const [tag, body] of Object.entries(object(tags, `$.facts.${taxonomy}`))) {
        concepts.push(factConcept(taxonomy, tag, body, `$.facts.${taxonomy}.${tag}`));
      }
    }
    return {
      cik: cik(file.cik, '$.cik'),
      entityName: nonEmpty(file.entityName, '$.entityName'),
      concepts,
    };
  });
}

const tableColumns = ['accessionNumber', 'filingDate', 'reportDate', 'acceptanceDateTime', 'form'];

function filingTable(value: JsonExact | undefined, path: string): SubmissionRow[] {
  const table = object(value, path);
  const columns = tableColumns.map((name) => array(table[name], `${path}.${name}`));
  const length = columns[0]?.length ?? 0;
  columns.forEach((column, i) => {
    if (column.length !== length) {
      fail(`${path}.${tableColumns[i] ?? ''}`, `${String(length)} entries like accessionNumber`);
    }
  });
  const [accessions = [], filingDates = [], reportDates = [], accepted = [], forms = []] = columns;
  return accessions.map((value, i) => {
    const reportPath = `${path}.reportDate[${String(i)}]`;
    const acceptedPath = `${path}.acceptanceDateTime[${String(i)}]`;
    const reportText = string(reportDates[i], reportPath);
    const acceptedTime = parseIsoTimestamp(string(accepted[i], acceptedPath));
    return {
      accession: accession(value, `${path}.accessionNumber[${String(i)}]`),
      filingDate: date(filingDates[i], `${path}.filingDate[${String(i)}]`),
      reportDate: reportText === '' ? null : date(reportText, reportPath),
      accepted: acceptedTime.ok ? acceptedTime.value : fail(acceptedPath, 'a UTC timestamp'),
      form: nonEmpty(forms[i], `${path}.form[${String(i)}]`),
    };
  });
}

function stringList(value: JsonExact | undefined, path: string): string[] {
  return array(value, path).map((item, i) => nonEmpty(item, `${path}[${String(i)}]`));
}

/**
 * Reads a submissions file. The fields Habitat uses must be present with their types (the filing
 * table's columns all of one length); other fields are not read. A file trimmed to these fields
 * parses the same as the full file.
 */
export function parseSubmissions(text: string): Result<Submissions, SecShapeError> {
  return guard(text, (root) => {
    const file = object(root, '$');
    const filings = object(file.filings, '$.filings');
    const olderPages = array(filings.files, '$.filings.files').map((page, i) => {
      const path = `$.filings.files[${String(i)}].name`;
      const name = string(object(page, `$.filings.files[${String(i)}]`).name, path);
      return SUBMISSIONS_PAGE_NAME.test(name) ? name : fail(path, 'a submissions page name');
    });
    const fiscalYearEnd = optionalString(file.fiscalYearEnd, '$.fiscalYearEnd');
    if (fiscalYearEnd !== null && !/^(0[1-9]|1[0-2])[0-3]\d$/.test(fiscalYearEnd)) {
      fail('$.fiscalYearEnd', 'an MMDD month and day');
    }
    return {
      cik: cik(file.cik, '$.cik'),
      name: nonEmpty(file.name, '$.name'),
      tickers: stringList(file.tickers, '$.tickers'),
      exchanges: stringList(file.exchanges, '$.exchanges'),
      sic: optionalString(file.sic, '$.sic'),
      fiscalYearEnd,
      formerNames: array(file.formerNames, '$.formerNames').map((former, i) =>
        nonEmpty(
          object(former, `$.formerNames[${String(i)}]`).name,
          `$.formerNames[${String(i)}].name`,
        ),
      ),
      filings: filingTable(filings.recent, '$.filings.recent'),
      olderPages,
    };
  });
}

/** Reads an older submissions page: the same filing table as `filings.recent`, at the top level. */
export function parseSubmissionsPage(text: string): Result<SubmissionsPage, SecShapeError> {
  return guard(text, (root) => ({ filings: filingTable(root, '$') }));
}
