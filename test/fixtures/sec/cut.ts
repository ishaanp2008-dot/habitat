import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FixtureEntry } from '../../../src/contracts/source.ts';
import type { IsoDate, Sha256Hex } from '../../../src/contracts/ids.ts';
import { parseIsoDate } from '../../../src/core/date.ts';
import { sha256, toHex } from '../../../src/core/hash.ts';
import { ExactNumber, parseJsonExact, type JsonExact } from '../../../src/core/json-exact.ts';
import { companyFactsUrl, submissionsUrl } from '../../../src/sources/sec/adapter.ts';

// Cuts the saved SEC samples in .data/samples/sec into the committed fixtures: chosen concepts of
// each company with every row they have, and the submissions file trimmed to the fields and
// accessions the normalizer reads. Run with `node test/fixtures/sec/cut.ts`; the output depends
// only on the sample bytes.

/** Bumped whenever the same samples would cut to different fixture bytes. */
export const CUTTER_VERSION = 1;

/** The concepts kept per company, each with all of its units and rows. */
export const CUT_CONCEPTS: Readonly<Record<string, readonly string[]>> = {
  '0000320193': [
    'dei:EntityCommonStockSharesOutstanding',
    'dei:EntityPublicFloat',
    'us-gaap:AccountsPayableCurrent',
    'us-gaap:AccruedLiabilitiesCurrent',
    'us-gaap:Assets',
    'us-gaap:EarningsPerShareDiluted',
    'us-gaap:LongTermDebt',
    'us-gaap:NetCashProvidedByUsedInOperatingActivities',
    'us-gaap:NetIncomeLoss',
    'us-gaap:PaymentsToAcquirePropertyPlantAndEquipment',
    'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax',
    'us-gaap:Revenues',
    'us-gaap:UnrecognizedTaxBenefits',
  ],
  '0000098677': [
    'dei:EntityPublicFloat',
    'us-gaap:Assets',
    'us-gaap:CashAndCashEquivalentsPeriodIncreaseDecrease',
    'us-gaap:CommonStockDividendsPerShareCashPaid',
    'us-gaap:CostOfGoodsSold',
    'us-gaap:CostOfRevenue',
    'us-gaap:NetCashProvidedByUsedInOperatingActivities',
    'us-gaap:NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
    'us-gaap:NetIncomeLoss',
    'us-gaap:PaymentsToAcquirePropertyPlantAndEquipment',
    'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax',
    'us-gaap:Revenues',
    'us-gaap:SalesRevenueNet',
  ],
};

type JsonObject = Readonly<Record<string, JsonExact>>;

function isObject(value: JsonExact | undefined): value is JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof ExactNumber)
  );
}

function objectAt(value: JsonExact | undefined, what: string): JsonObject {
  if (!isObject(value)) {
    throw new Error(`sample: ${what} is not an object`);
  }
  return value;
}

function arrayAt(value: JsonExact | undefined, what: string): readonly JsonExact[] {
  if (!Array.isArray(value)) {
    throw new Error(`sample: ${what} is not an array`);
  }
  return value as readonly JsonExact[];
}

function scalar(value: JsonExact): string {
  return value instanceof ExactNumber ? value.source : JSON.stringify(value);
}

function inline(value: JsonExact): string {
  if (Array.isArray(value)) {
    return `[${(value as readonly JsonExact[]).map(inline).join(',')}]`;
  }
  if (isObject(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${JSON.stringify(k)}:${inline(v)}`)
      .join(',')}}`;
  }
  return scalar(value);
}

/**
 * Writes JSON with number tokens exactly as they were read: objects and arrays expanded two
 * spaces per level, except that an object inside an array is written on one line, so each fact
 * row is one line. Ends with a newline.
 */
export function writeExactJson(value: JsonExact): string {
  const write = (node: JsonExact, indent: string): string => {
    const inner = `${indent}  `;
    if (Array.isArray(node)) {
      const items = node as readonly JsonExact[];
      if (items.length === 0) {
        return '[]';
      }
      const lines = items.map(
        (item) => inner + (isObject(item) ? inline(item) : write(item, inner)),
      );
      return `[\n${lines.join(',\n')}\n${indent}]`;
    }
    if (isObject(node)) {
      const entries = Object.entries(node);
      if (entries.length === 0) {
        return '{}';
      }
      const lines = entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${write(v, inner)}`);
      return `{\n${lines.join(',\n')}\n${indent}}`;
    }
    return scalar(node);
  };
  return `${write(value, '')}\n`;
}

function parseSample(text: string, what: string): JsonObject {
  const parsed = parseJsonExact(text);
  if (!parsed.ok) {
    throw new Error(`sample: ${what} is not JSON`);
  }
  return objectAt(parsed.value, what);
}

/**
 * Keeps the named concepts of a companyfacts file with every unit and row, in the sample's own
 * order, and the accessions their rows cite. A named concept missing from the file is an error.
 */
export function cutCompanyFacts(
  text: string,
  concepts: readonly string[],
): { text: string; accessions: Set<string> } {
  const file = parseSample(text, 'companyfacts');
  const facts = objectAt(file.facts, 'facts');
  const kept: Record<string, Record<string, JsonExact>> = {};
  const accessions = new Set<string>();
  for (const [taxonomy, tags] of Object.entries(facts)) {
    for (const [tag, body] of Object.entries(objectAt(tags, taxonomy))) {
      if (!concepts.includes(`${taxonomy}:${tag}`)) {
        continue;
      }
      (kept[taxonomy] ??= {})[tag] = body;
      for (const rows of Object.values(objectAt(objectAt(body, tag).units, `${tag}.units`))) {
        for (const row of arrayAt(rows, tag)) {
          const accn = objectAt(row, tag).accn;
          if (typeof accn === 'string') {
            accessions.add(accn);
          }
        }
      }
    }
  }
  const missing = concepts.filter(
    (name) => kept[name.split(':')[0] ?? '']?.[name.split(':')[1] ?? ''] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(`sample: no such concepts: ${missing.join(', ')}`);
  }
  return {
    text: writeExactJson({
      cik: file.cik ?? null,
      entityName: file.entityName ?? null,
      facts: kept,
    }),
    accessions,
  };
}

const usedColumns = ['accessionNumber', 'filingDate', 'reportDate', 'acceptanceDateTime', 'form'];

/**
 * Trims a submissions file to the fields the normalizer reads, and its recent filing table to the
 * rows of `accessions`, in the sample's order. `filings.files` keeps every page name.
 */
export function cutSubmissions(text: string, accessions: ReadonlySet<string>): string {
  const file = parseSample(text, 'submissions');
  const filings = objectAt(file.filings, 'filings');
  const recent = objectAt(filings.recent, 'filings.recent');
  const numbers = arrayAt(recent.accessionNumber, 'accessionNumber');
  const rows = numbers.flatMap((accn, i) =>
    typeof accn === 'string' && accessions.has(accn) ? [i] : [],
  );
  const table = Object.fromEntries(
    usedColumns.map((name) => {
      const column = arrayAt(recent[name], name);
      return [name, rows.map((i) => column[i] ?? null)];
    }),
  );
  const pick = (name: string): JsonExact => file[name] ?? null;
  return writeExactJson({
    cik: pick('cik'),
    name: pick('name'),
    tickers: pick('tickers'),
    exchanges: pick('exchanges'),
    sic: pick('sic'),
    fiscalYearEnd: pick('fiscalYearEnd'),
    formerNames: arrayAt(file.formerNames, 'formerNames').map((f) => ({
      name: objectAt(f, 'formerNames').name ?? null,
    })),
    filings: {
      recent: table,
      files: arrayAt(filings.files, 'filings.files').map((f) => ({
        name: objectAt(f, 'files').name ?? null,
      })),
    },
  });
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The day of an HTTP `Date` header (`Tue, 01 Dec 2026 18:50:21 GMT`) as `2026-12-01`. */
export function headerDay(headers: string): IsoDate {
  const match = /^Date: \w{3}, (\d{2}) (\w{3}) (\d{4}) /m.exec(headers);
  const month = months.indexOf(match?.[2] ?? '') + 1;
  const parsed = parseIsoDate(
    `${match?.[3] ?? ''}-${String(month).padStart(2, '0')}-${match?.[1] ?? ''}`,
  );
  if (!parsed.ok) {
    throw new Error('sample: headers have no Date line');
  }
  return parsed.value;
}

function hash(text: string | Uint8Array): Sha256Hex {
  return toHex(
    sha256(typeof text === 'string' ? new TextEncoder().encode(text) : text),
  ) as Sha256Hex;
}

function main(root: string): void {
  const samples = join(root, '.data', 'samples', 'sec');
  const out = join(root, 'test', 'fixtures', 'sec');
  const blobs = join(out, 'blobs');
  rmSync(blobs, { recursive: true, force: true });
  mkdirSync(blobs, { recursive: true });
  const entries: FixtureEntry[] = [];
  const write = (source: string, url: string, cut: string): void => {
    const bytes = readFileSync(join(samples, source));
    const sha = hash(cut);
    writeFileSync(join(blobs, sha), cut);
    entries.push({
      url,
      cursor: '-',
      fetchedOn: headerDay(readFileSync(join(samples, `${source}.headers`), 'utf8')),
      sourceSha256: hash(bytes),
      sha256: sha,
      cutterVersion: CUTTER_VERSION,
    });
  };
  for (const [cik, concepts] of Object.entries(CUT_CONCEPTS)) {
    const source = `companyfacts-CIK${cik}.json`;
    const cut = cutCompanyFacts(readFileSync(join(samples, source), 'utf8'), concepts);
    write(source, companyFactsUrl(cik), cut.text);
    const submissions = `submissions-CIK${cik}.json`;
    if (readdirSync(samples).includes(submissions)) {
      const text = cutSubmissions(readFileSync(join(samples, submissions), 'utf8'), cut.accessions);
      write(submissions, submissionsUrl(cik), text);
    }
  }
  entries.sort((a, b) => (a.url < b.url ? -1 : 1));
  writeFileSync(join(out, 'MANIFEST.json'), `${JSON.stringify(entries, null, 2)}\n`);
  process.stdout.write(`wrote ${String(entries.length)} fixtures to ${out}\n`);
}

if (import.meta.main) {
  main(join(import.meta.dirname, '..', '..', '..'));
}
