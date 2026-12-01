import { describe, expect, it } from 'vitest';
import {
  APPLE,
  TOOTSIE,
  companyFactsText,
  fetchedFixtures,
  joinedFacts,
  normalizedFixture,
} from '../../../test/fixtures/sec/load.ts';
import type { Accession, ConceptId, Decimal, IsoDate, IsoTimestamp } from '../../contracts/ids.ts';
import { RECORD_KINDS } from '../../contracts/records.ts';
import { parseDecimal } from '../../core/decimal.ts';
import { companyFilesOf } from './adapter.ts';
import { normalizeCompany, type CompanyFiles } from './normalize.ts';
import type { CompanyFacts, FactRow, Submissions } from './parse.ts';
import { secDraftId } from './record-id.ts';

// Reads fact rows straight from the fixture text, one row per line, without a JSON parser, so the
// check below does not share the normalizer's number handling.
function scanRows(text: string): string[] {
  const out: string[] = [];
  let taxonomy = '';
  let concept = '';
  let unit = '';
  for (const line of text.split('\n')) {
    taxonomy = /^ {4}"([^"]+)": \{$/.exec(line)?.[1] ?? taxonomy;
    concept = /^ {6}"([^"]+)": \{$/.exec(line)?.[1] ?? concept;
    unit = /^ {10}"([^"]+)": \[$/.exec(line)?.[1] ?? unit;
    if (!line.startsWith('            {')) {
      continue;
    }
    const field = (name: string): string =>
      new RegExp(`"${name}":("[^"]*"|[-0-9.eE+]+)`).exec(line)?.[1]?.replaceAll('"', '') ?? '';
    const token = field('val');
    const value = parseDecimal(token);
    if (!value.ok) {
      throw new Error(`test setup: ${token} is not a number`);
    }
    out.push(
      [
        `${taxonomy}:${concept}`,
        unit,
        field('start'),
        field('end'),
        field('accn'),
        value.value,
      ].join('|'),
    );
  }
  return out;
}

function files(cik: string): CompanyFiles {
  return companyFilesOf(cik, fetchedFixtures(cik));
}

function filingOf(cik: string, accession: string): Record<string, unknown> | undefined {
  return normalizedFixture(cik).unit.drafts.find(
    (d) => d.kind === 'filing' && d.record.accession === accession,
  )?.record as Record<string, unknown> | undefined;
}

describe.each([
  ['Apple', APPLE],
  ['Tootsie Roll', TOOTSIE],
])('normalizing the %s fixture', (_name, cik) => {
  it('gives every source row exactly one assertion whose value is the exact source token', () => {
    const expected = scanRows(companyFactsText(cik)).sort();
    const actual = joinedFacts(normalizedFixture(cik))
      .map((f) =>
        [
          f.slot.concept,
          f.slot.unit,
          f.slot.start ?? '',
          f.slot.end,
          f.filing.accession,
          f.value,
        ].join('|'),
      )
      .sort();
    expect(new Set(expected).size).toBe(expected.length);
    expect(actual).toEqual(expected);
  });

  it('emits unique drafts ordered by kind and then id', () => {
    const drafts = normalizedFixture(cik).unit.drafts;
    const keys = drafts.map((d) =>
      d.kind === 'passage' ? 'passage' : `${String(RECORD_KINDS.indexOf(d.kind))}:${secDraftId(d)}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(keys);
  });

  it('gives the same drafts and labels for the files in any order and any number of copies', () => {
    const once = normalizeCompany(files(cik));
    const given = files(cik);
    const twice = normalizeCompany({
      companyFacts: [...given.companyFacts, ...given.companyFacts].reverse(),
      submissions: [...given.submissions, ...given.submissions],
      pages: [],
    });
    expect(twice).toEqual(once);
  });
});

describe('filings', () => {
  it('take form, dates and report date from submissions when the accession is there', () => {
    expect(filingOf(APPLE, '0000320193-23-000106')).toEqual({
      accession: '0000320193-23-000106',
      cik: '0000320193',
      form: '10-K',
      filed: '2023-11-03',
      accepted: '2023-11-02T22:08:27.000Z',
      reportDate: '2023-09-30',
      reportDateFrom: 'submissions',
      fy: 2023,
      fp: 'FY',
    });
  });

  it('take the latest period end of their facts, cover-page facts aside, when it is not', () => {
    // Apple's fiscal 2012 10-K predates the saved submissions page; its cover-page share count is
    // dated 2012-10-19, after the period it reports on.
    expect(filingOf(APPLE, '0001193125-12-444068')).toMatchObject({
      form: '10-K',
      filed: '2012-10-31',
      accepted: null,
      reportDate: '2012-09-29',
      reportDateFrom: 'facts',
      fy: 2012,
      fp: 'FY',
    });
  });

  it('come only from facts for a company without submissions', () => {
    const filings = normalizedFixture(TOOTSIE).unit.drafts.flatMap((d) =>
      d.kind === 'filing' ? [d.record] : [],
    );
    expect(filings.length).toBeGreaterThan(30);
    expect(new Set(filings.map((f) => f.reportDateFrom))).toEqual(new Set(['facts']));
  });

  it('keep a null fy and fp, as on an 8-K', () => {
    expect(filingOf(APPLE, '0001193125-15-023732')).toMatchObject({
      form: '8-K',
      fy: null,
      fp: null,
    });
  });
});

describe('entities and coverage', () => {
  it('read the company from submissions when present', () => {
    const entity = normalizedFixture(APPLE).unit.drafts.find((d) => d.kind === 'entity')?.record;
    expect(entity).toMatchObject({
      key: 'sec:cik:0000320193',
      kind: 'company',
      name: 'Apple Inc.',
      tickers: ['AAPL'],
      attrs: [
        ['fiscalYearEnd', '0925'],
        ['sic', '3571'],
        ['exchanges', 'Nasdaq'],
      ],
    });
  });

  it('fall back to the companyfacts name, dated by the newest filing', () => {
    const entity = normalizedFixture(TOOTSIE).unit.drafts.find((d) => d.kind === 'entity')?.record;
    expect(entity).toMatchObject({
      name: 'TOOTSIE ROLL INDUSTRIES INC',
      tickers: [],
      attrs: [],
    });
    expect(entity && 'asOf' in entity && entity.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  });

  it('state the XBRL span from the first 10-K or 10-Q to the latest report date, and no membership', () => {
    const coverage = normalizedFixture(APPLE).unit.drafts.flatMap((d) =>
      d.kind === 'coverage' ? [d.record] : [],
    );
    expect(coverage.map((c) => c.kind)).toEqual(['sec_xbrl']);
    const xbrl = coverage.find((c) => c.kind === 'sec_xbrl');
    expect(xbrl?.from).toBe('2009-06-27');
    expect(xbrl?.to).toBe('2026-09-26');
    expect(xbrl?.detail[0]?.[0]).toBe('firstAccession');
  });

  it('give each submissions copy its own entity and XBRL span, over the filings it knew', () => {
    const given = files(APPLE);
    const [newer] = given.submissions;
    if (newer === undefined) {
      throw new Error('test setup: no Apple submissions');
    }
    // An older copy of the same file: the rows accepted up to the fiscal 2015 10-K.
    const k2015 = newer.filings.find((r) => r.form === '10-K' && r.reportDate === '2015-09-26');
    if (k2015 === undefined) {
      throw new Error('test setup: no fiscal 2015 10-K');
    }
    const older: Submissions = {
      ...newer,
      filings: newer.filings.filter((r) => r.accepted <= k2015.accepted),
    };
    const result = normalizeCompany({ ...given, submissions: [newer, older] });
    const drafts = result.ok ? result.value.unit.drafts : [];
    const entities = drafts.flatMap((d) => (d.kind === 'entity' ? [d.record.asOf] : []));
    expect(entities.sort()).toEqual([k2015.accepted, maxAccepted(newer)].sort());
    const spans = drafts
      .flatMap((d) => (d.kind === 'coverage' ? [[d.record.asOf, d.record.from, d.record.to]] : []))
      .sort();
    expect(spans).toEqual([
      [k2015.accepted, '2009-06-27', '2015-09-26'],
      [maxAccepted(newer), '2009-06-27', '2026-09-26'],
    ]);
  });
});

function maxAccepted(submissions: Submissions): string {
  return submissions.filings.map((r) => r.accepted).reduce((a, b) => (a > b ? a : b));
}

describe('normalizeCompany refuses', () => {
  const given = files(APPLE);
  const [facts] = given.companyFacts;
  const [submissions] = given.submissions;
  if (facts === undefined || submissions === undefined) {
    throw new Error('test setup: Apple fixtures missing');
  }

  it('a company without a companyfacts file', () => {
    const result = normalizeCompany({ companyFacts: [], submissions: [submissions], pages: [] });
    expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
  });

  it('fy that varies within one accession', () => {
    const concept = facts.concepts[0];
    const unit = concept?.units[0];
    const row = unit?.rows[0];
    if (concept === undefined || unit === undefined || row === undefined) {
      throw new Error('test setup: no rows');
    }
    const changed: CompanyFacts = {
      ...facts,
      concepts: [
        { ...concept, units: [{ unit: unit.unit, rows: [...unit.rows, { ...row, fy: 1999 }] }] },
        ...facts.concepts.slice(1),
      ],
    };
    const result = normalizeCompany({ ...given, companyFacts: [changed] });
    expect(!result.ok && result.error.code).toBe('E_SEC_FISCAL_VARIES');
  });

  it('an accession missing from submissions when every page was fetched', () => {
    const complete: Submissions = { ...submissions, olderPages: [] };
    const result = normalizeCompany({ ...given, submissions: [complete] });
    expect(!result.ok && result.error.code).toBe('E_SEC_ACCESSION_MISSING');
  });

  it('two submissions copies that disagree about one filing', () => {
    const [first, ...rest] = submissions.filings;
    if (first === undefined) {
      throw new Error('test setup: no filings');
    }
    const other: Submissions = {
      ...submissions,
      filings: [{ ...first, reportDate: null }, ...rest],
    };
    const result = normalizeCompany({ ...given, submissions: [submissions, other] });
    expect(!result.ok && result.error.code).toBe('E_SEC_FILING_CONFLICT');
  });
});

describe('normalizeCompany with every submissions page', () => {
  // A hand-built older page: one row per accession the saved recent page lacks, with the dates
  // its facts give. Real older pages are not among the saved samples.
  it('takes every filing from submissions and needs no fallback', () => {
    const given = files(APPLE);
    const fallback = normalizedFixture(APPLE).unit.drafts.flatMap((d) =>
      d.kind === 'filing' && d.record.reportDateFrom === 'facts' ? [d.record] : [],
    );
    const page = {
      filings: fallback.map((f) => ({
        accession: f.accession,
        filingDate: f.filed,
        reportDate: f.reportDate,
        accepted: `${f.filed}T00:00:00.000Z` as IsoTimestamp,
        form: f.form,
      })),
    };
    const result = normalizeCompany({
      ...given,
      pages: [{ name: 'CIK0000320193-submissions-001.json', page }],
    });
    const froms = result.ok
      ? result.value.unit.drafts.flatMap((d) =>
          d.kind === 'filing' ? [d.record.reportDateFrom] : [],
        )
      : [];
    expect(fallback.length).toBeGreaterThan(0);
    expect(new Set(froms)).toEqual(new Set(['submissions']));
  });
});

describe('normalizeCompany on small hand-written inputs', () => {
  const row: FactRow = {
    start: null,
    end: '2024-03-01' as IsoDate,
    val: '5' as Decimal,
    accn: '0000000001-24-000001' as Accession,
    fy: null,
    fp: null,
    form: '8-K',
    filed: '2024-03-02' as IsoDate,
  };
  const company = (cik: string, rows: FactRow[]): CompanyFacts => ({
    cik,
    entityName: 'Example Co',
    concepts: [
      {
        concept: 'us-gaap:Revenues' as ConceptId,
        label: null,
        description: null,
        units: [{ unit: 'USD', rows }],
      },
    ],
  });

  it('states no coverage for a company with no 10-K or 10-Q', () => {
    const result = normalizeCompany({
      companyFacts: [company('0000000001', [row])],
      submissions: [],
      pages: [],
    });
    const kinds = result.ok
      ? result.value.unit.drafts.flatMap((d) => (d.kind === 'coverage' ? [d.record.kind] : []))
      : ['failed'];
    expect(kinds).toEqual([]);
    expect(result.ok && result.value.labelling.labels).toEqual([]);
  });

  it('stores an empty label or description as null, so both spellings give one concept', () => {
    const conceptsOf = (label: string | null, description: string | null): unknown[] => {
      const [concept] = company('0000000001', [row]).concepts;
      if (concept === undefined) {
        throw new Error('test setup: no concept');
      }
      const result = normalizeCompany({
        companyFacts: [
          {
            cik: '0000000001',
            entityName: 'Example Co',
            concepts: [{ ...concept, label, description }],
          },
        ],
        submissions: [],
        pages: [],
      });
      return result.ok ? result.value.unit.drafts.filter((d) => d.kind === 'concept') : [];
    };
    const empty = conceptsOf('', '');
    expect(empty).toEqual(conceptsOf(null, null));
    expect(empty).toEqual([
      {
        kind: 'concept',
        record: { key: 'us-gaap:Revenues', label: null, description: null, asOf: '2024-01-01' },
      },
    ]);
    expect(conceptsOf('Revenues', '')).not.toEqual(empty);
  });

  it('refuses a companyfacts file with no fact rows, which dates nothing', () => {
    const result = normalizeCompany({
      companyFacts: [company('0000000001', [])],
      submissions: [],
      pages: [],
    });
    expect(!result.ok && result.error.code).toBe('E_SOURCE_SHAPE');
  });

  it('refuses a submissions file with no filings, which dates nothing', () => {
    const submissions: Submissions = {
      cik: '0000000001',
      name: 'Example Co',
      tickers: [],
      exchanges: [],
      sic: null,
      fiscalYearEnd: null,
      formerNames: [],
      filings: [],
      olderPages: [],
    };
    const result = normalizeCompany({
      companyFacts: [company('0000000001', [row])],
      submissions: [submissions],
      pages: [],
    });
    expect(!result.ok && result.error.code).toBe('E_SOURCE_SHAPE');
  });

  it('refuses a form that varies within one accession', () => {
    const facts = company('0000000001', [
      row,
      { ...row, end: '2024-02-01' as IsoDate, form: '8-K/A' },
    ]);
    const result = normalizeCompany({ companyFacts: [facts], submissions: [], pages: [] });
    expect(!result.ok && result.error.code).toBe('E_SEC_FILING_CONFLICT');
  });

  it('refuses files of two companies', () => {
    const result = normalizeCompany({
      companyFacts: [company('0000000001', [row]), company('0000000002', [row])],
      submissions: [],
      pages: [],
    });
    expect(!result.ok && result.error.message).toContain('0000000001, 0000000002');
  });

  it('refuses a CIK that is not ten digits', () => {
    const result = normalizeCompany({
      companyFacts: [company('1x', [row])],
      submissions: [],
      pages: [],
    });
    expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
  });
});
