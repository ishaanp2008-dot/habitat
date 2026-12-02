import { describe, expect, it } from 'vitest';
import {
  APPLE,
  TOOTSIE,
  fetchedFixtures,
  normalizedFixture,
} from '../../../test/fixtures/sec/load.ts';
import type { IsoTimestamp } from '../../contracts/ids.ts';
import { companyFilesOf } from './adapter.ts';
import type { CompanyFiles } from './filings.ts';
import { normalizeCompany } from './normalize.ts';
import type { CompanyFacts, Submissions } from './parse.ts';

// Filing drafts as the normalizer emits them for the committed fixtures.
function files(cik: string): CompanyFiles {
  return companyFilesOf(cik, fetchedFixtures(cik));
}

function filingOf(cik: string, accession: string): Record<string, unknown> | undefined {
  return normalizedFixture(cik).unit.drafts.find(
    (d) => d.kind === 'filing' && d.record.accession === accession,
  )?.record as Record<string, unknown> | undefined;
}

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

describe('filings are refused when', () => {
  const given = files(APPLE);
  const [facts] = given.companyFacts;
  const [submissions] = given.submissions;
  if (facts === undefined || submissions === undefined) {
    throw new Error('test setup: Apple fixtures missing');
  }

  it('fy varies within one accession', () => {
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

  it('an accession is missing from submissions when every page was fetched', () => {
    const complete: Submissions = { ...submissions, olderPages: [] };
    const result = normalizeCompany({ ...given, submissions: [complete] });
    expect(!result.ok && result.error.code).toBe('E_SEC_ACCESSION_MISSING');
  });

  it('two submissions copies disagree about one filing', () => {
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
