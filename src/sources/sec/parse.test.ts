import { describe, expect, it } from 'vitest';
import {
  companyFactsText,
  fixtureBytes,
  fixtureManifest,
} from '../../../test/fixtures/sec/load.ts';
import { APPLE } from '../../../test/fixtures/sec/load.ts';
import { submissionsUrl } from './adapter.ts';
import { parseCompanyFacts, parseSubmissions, parseSubmissionsPage } from './parse.ts';

function facts(rows: string, extra = ''): string {
  return `{"cik":1,"entityName":"Example Co"${extra},"facts":{"us-gaap":{"Revenues":{"label":"Revenues","description":null,"units":{"USD":[${rows}]}}}}}`;
}

const row = (fields: string): string =>
  `{${fields}"accn":"0000000001-24-000001","fy":2024,"fp":"FY","form":"10-K","filed":"2024-03-01"}`;

function submissionsText(): string {
  const entry = fixtureManifest().find((e) => e.url === submissionsUrl(APPLE));
  if (entry === undefined) {
    throw new Error('test setup: no submissions fixture');
  }
  return new TextDecoder().decode(fixtureBytes(entry.sha256));
}

describe('parseCompanyFacts', () => {
  it('reads the Apple fixture: ten-digit CIK, every concept, every row', () => {
    const parsed = parseCompanyFacts(companyFactsText(APPLE));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.cik).toBe('0000320193');
    expect(parsed.value.entityName).toBe('Apple Inc.');
    expect(parsed.value.concepts.map((c) => c.concept)).toContain(
      'us-gaap:UnrecognizedTaxBenefits',
    );
    const rows = parsed.value.concepts.flatMap((c) => c.units.flatMap((u) => u.rows));
    const lines = companyFactsText(APPLE)
      .split('\n')
      .filter((line) => line.includes('"accn"'));
    expect(rows.length).toBe(lines.length);
  });

  it.each([
    ['9007199254740993', '9007199254740993'],
    ['-12.50', '-12.5'],
    ['1E+3', '1000'],
    ['0.10', '0.1'],
    ['-0', '0'],
  ])('keeps the value %s exactly, as %s, never through a float', (token, expected) => {
    const parsed = parseCompanyFacts(facts(row(`"end":"2023-12-31","val":${token},`)));
    expect(parsed.ok && parsed.value.concepts[0]?.units[0]?.rows[0]?.val).toBe(expected);
  });

  it('accepts null fy and fp, as on 8-K rows', () => {
    const text = facts(
      '{"end":"2023-12-31","val":5,"accn":"0000000001-24-000001","fy":null,"fp":null,"form":"8-K","filed":"2024-03-01"}',
    );
    const parsed = parseCompanyFacts(text);
    expect(parsed.ok && parsed.value.concepts[0]?.units[0]?.rows[0]).toMatchObject({
      fy: null,
      fp: null,
      start: null,
    });
  });

  it('drops frame after checking it is a string', () => {
    const parsed = parseCompanyFacts(facts(row('"end":"2023-12-31","val":1,"frame":"CY2023Q4I",')));
    expect(
      parsed.ok && Object.keys(parsed.value.concepts[0]?.units[0]?.rows[0] ?? {}),
    ).not.toContain('frame');
  });

  it.each([
    [
      'an unknown field in a row',
      facts(row('"end":"2023-12-31","val":1,"extra":true,')),
      '$.facts.us-gaap.Revenues.units.USD[0].extra',
    ],
    [
      'a value given as a string',
      facts(row('"end":"2023-12-31","val":"1",')),
      '$.facts.us-gaap.Revenues.units.USD[0].val',
    ],
    ['a missing end', facts(row('"val":1,')), '$.facts.us-gaap.Revenues.units.USD[0].end'],
    [
      'a start after the end',
      facts(row('"start":"2024-01-01","end":"2023-12-31","val":1,')),
      '$.facts.us-gaap.Revenues.units.USD[0].start',
    ],
    [
      'a malformed accession',
      facts(row('"end":"2023-12-31","val":1,').replace('0000000001-24-000001', '1-24-1')),
      '$.facts.us-gaap.Revenues.units.USD[0].accn',
    ],
    ['an unknown top-level field', facts(row('"end":"2023-12-31","val":1,'), ',"x":1'), '$.x'],
    ['text that is not JSON', '{"cik":', '$'],
  ])('rejects %s, naming its path', (_case, text, path) => {
    const parsed = parseCompanyFacts(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('E_SOURCE_SHAPE');
      expect(parsed.error.path).toBe(path);
      expect(parsed.error.message.startsWith(`E_SOURCE_SHAPE: ${path}`)).toBe(true);
    }
  });
});

describe('parseSubmissions', () => {
  it('reads the trimmed Apple submissions fixture', () => {
    const parsed = parseSubmissions(submissionsText());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value).toMatchObject({
      cik: '0000320193',
      name: 'Apple Inc.',
      tickers: ['AAPL'],
      fiscalYearEnd: '0925',
      olderPages: ['CIK0000320193-submissions-001.json'],
    });
    expect(parsed.value.formerNames).toContain('APPLE COMPUTER INC');
    const tenK = parsed.value.filings.find((f) => f.accession === '0000320193-23-000106');
    expect(tenK).toEqual({
      accession: '0000320193-23-000106',
      filingDate: '2023-11-03',
      reportDate: '2023-09-30',
      accepted: '2023-11-02T22:08:27.000Z',
      form: '10-K',
    });
  });

  it('reads an empty report date, as EDGAR gives for a 424B2, as null', () => {
    const parsed = parseSubmissions(submissionsText().replace('"2023-09-30"', '""'));
    const blank = parsed.ok ? parsed.value.filings.filter((f) => f.reportDate === null) : [];
    expect(blank.map((f) => f.accession)).toEqual(['0000320193-23-000106']);
  });

  it('rejects a filing table whose columns differ in length, naming the column', () => {
    const text = submissionsText().replace(/"form": \[\n\s+"[^"]+",/, '"form": [');
    const parsed = parseSubmissions(text);
    expect(!parsed.ok && parsed.error.path).toBe('$.filings.recent.form');
  });

  it('rejects a fiscal year end that is not MMDD', () => {
    const parsed = parseSubmissions(submissionsText().replace('"0925"', '"925"'));
    expect(!parsed.ok && parsed.error.path).toBe('$.fiscalYearEnd');
  });
});

describe('parseSubmissionsPage', () => {
  it('reads a filing table at the top level, the shape of filings.recent', () => {
    const recent = (JSON.parse(submissionsText()) as { filings: { recent: unknown } }).filings
      .recent;
    const page = parseSubmissionsPage(JSON.stringify(recent));
    const full = parseSubmissions(submissionsText());
    expect(page.ok && full.ok && page.value.filings).toEqual(full.ok && full.value.filings);
  });

  it('rejects a page without the table, naming the column', () => {
    const page = parseSubmissionsPage('{}');
    expect(!page.ok && page.error.path).toBe('$.accessionNumber');
  });
});

describe('parseCompanyFacts names', () => {
  it('rejects a taxonomy that is not lower case', () => {
    const parsed = parseCompanyFacts(
      facts(row('"end":"2023-12-31","val":1,')).replace('us-gaap', 'US-GAAP'),
    );
    expect(!parsed.ok && parsed.error.path).toBe('$.facts.US-GAAP.Revenues');
  });

  it('rejects an empty unit', () => {
    const parsed = parseCompanyFacts(
      facts(row('"end":"2023-12-31","val":1,')).replace('"USD"', '""'),
    );
    expect(!parsed.ok && parsed.error.path).toBe('$.facts.us-gaap.Revenues.units.');
  });
});
