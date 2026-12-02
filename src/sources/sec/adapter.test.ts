import { describe, expect, it } from 'vitest';
import { APPLE, TOOTSIE, fetchedFixtures } from '../../../test/fixtures/sec/load.ts';
import type { Sha256Hex } from '../../contracts/ids.ts';
import type { Fetched } from '../../contracts/source.ts';
import {
  companyFactsUrl,
  secAdapter,
  secConfig,
  submissionsPageUrl,
  submissionsUrl,
  type SecParsed,
} from './adapter.ts';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('secAdapter.plan', () => {
  it('asks first for each company submissions and companyfacts files, by ten-digit CIK', () => {
    expect(secAdapter.plan({ ciks: ['320193', '98677'] }, [])).toEqual([
      { url: 'https://data.sec.gov/submissions/CIK0000320193.json', cursor: '-', unit: APPLE },
      {
        url: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json',
        cursor: '-',
        unit: APPLE,
      },
      { url: submissionsUrl(TOOTSIE), cursor: '-', unit: TOOTSIE },
      { url: companyFactsUrl(TOOTSIE), cursor: '-', unit: TOOTSIE },
    ]);
  });

  it('adds every older submissions page a fetched submissions file names', () => {
    const plan = secAdapter.plan({ ciks: [APPLE] }, fetchedFixtures(APPLE));
    expect(plan.map((item) => item.url)).toEqual([
      submissionsUrl(APPLE),
      companyFactsUrl(APPLE),
      'https://data.sec.gov/submissions/CIK0000320193-submissions-001.json',
    ]);
    expect(
      secAdapter.plan({ ciks: [APPLE] }, [...fetchedFixtures(APPLE), ...fetchedFixtures(APPLE)]),
    ).toEqual(plan);
  });

  it('names no URL for a CIK that is not 1 to 10 digits', () => {
    expect(secAdapter.plan({ ciks: ['12345678901', 'abc', '../x'] }, [])).toEqual([]);
  });
});

describe('secConfig', () => {
  it('pads each CIK to ten digits and drops duplicates, keeping the order given', () => {
    expect(secConfig(['98677', '320193', '0000098677'])).toEqual({
      ok: true,
      value: { ciks: [TOOTSIE, APPLE] },
    });
  });

  it('refuses the whole list when any entry is not 1 to 10 digits, naming each one', () => {
    const result = secConfig(['320193', '12345678901', 'abc', '']);
    expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
    expect(!result.ok && result.error.message).toBe(
      'E_BAD_INPUT: not a CIK: "12345678901", "abc", ""; a CIK is 1 to 10 digits, one per line.',
    );
  });
});

describe('secAdapter.parse', () => {
  it('parses a companyfacts URL as companyfacts', () => {
    const [, facts] = fetchedFixtures(APPLE);
    expect(facts?.parsed.kind).toBe('companyfacts');
  });

  it('parses an older page URL as a filing table', () => {
    const url = submissionsPageUrl('CIK0000320193-submissions-001.json');
    const page = JSON.stringify({
      accessionNumber: ['0001193125-12-444068'],
      filingDate: ['2012-10-31'],
      reportDate: ['2012-09-29'],
      acceptanceDateTime: ['2012-10-31T20:00:00.000Z'],
      form: ['10-K'],
    });
    const parsed = secAdapter.parse({ url, cursor: '-', unit: APPLE }, encode(page));
    expect(parsed.ok && parsed.value.kind).toBe('submissions_page');
  });

  it('refuses a URL it does not plan, and bytes that are not UTF-8', () => {
    const other = secAdapter.parse(
      { url: 'https://example.com/x.json', cursor: '-', unit: null },
      encode('{}'),
    );
    expect(!other.ok && other.error.code).toBe('E_SOURCE_SHAPE');
    const item = { url: companyFactsUrl(APPLE), cursor: '-', unit: APPLE };
    const binary = secAdapter.parse(item, Uint8Array.of(0xff, 0xfe, 0x00));
    expect(!binary.ok && binary.error.message).toContain('not UTF-8');
  });

  it('reports a shape error with its path', () => {
    const item = { url: submissionsUrl(APPLE), cursor: '-', unit: APPLE };
    const parsed = secAdapter.parse(item, encode('{"cik":"320193"}'));
    expect(!parsed.ok && parsed.error.message).toBe(
      'E_SOURCE_SHAPE: $.filings: expected an object',
    );
  });
});

describe('secAdapter.normalize', () => {
  it('normalizes only the files of the unit asked for', () => {
    const both: Fetched<SecParsed>[] = [...fetchedFixtures(TOOTSIE), ...fetchedFixtures(APPLE)];
    const apple = secAdapter.normalize(APPLE, both);
    const appleOnly = secAdapter.normalize(APPLE, fetchedFixtures(APPLE));
    expect(apple).toEqual(appleOnly);
    expect(apple.ok && apple.value.chunks).toEqual([]);
    expect(apple.ok && apple.value.labels.map((l) => l.entity)).toEqual(['sec:cik:0000320193']);
  });

  it('refuses files of another company fetched under the unit', () => {
    const misfiled = fetchedFixtures(TOOTSIE).map((f) => ({
      ...f,
      item: { ...f.item, unit: APPLE },
    }));
    const result = secAdapter.normalize(APPLE, misfiled);
    expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
  });
});

describe('secAdapter.normalize with an older page', () => {
  it('counts the page as fetched, so an accession on neither page is refused', () => {
    const name = 'CIK0000320193-submissions-001.json';
    const item = { url: submissionsPageUrl(name), cursor: '-', unit: APPLE };
    const page = JSON.stringify({
      accessionNumber: ['0001193125-12-444068'],
      filingDate: ['2012-10-31'],
      reportDate: ['2012-09-29'],
      acceptanceDateTime: ['2012-10-31T20:05:12.000Z'],
      form: ['10-K'],
    });
    const parsed = secAdapter.parse(item, encode(page));
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const blob = 'b'.repeat(64) as Sha256Hex;
    const result = secAdapter.normalize(APPLE, [
      ...fetchedFixtures(APPLE),
      { item, blob, parsed: parsed.value },
    ]);
    expect(!result.ok && result.error.code).toBe('E_SEC_ACCESSION_MISSING');
    expect(!result.ok && result.error.message).not.toContain('0001193125-12-444068');
  });

  it('passes a normalization failure through', () => {
    const result = secAdapter.normalize(APPLE, []);
    expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
  });
});
