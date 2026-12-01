import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256, toHex } from '../../../src/core/hash.ts';
import { CUT_CONCEPTS, cutCompanyFacts, cutSubmissions } from './cut.ts';
import {
  APPLE,
  TOOTSIE,
  companyFactsText,
  fixtureBytes,
  fixtureDir,
  fixtureManifest,
  joinedFacts,
  normalizedFixture,
} from './load.ts';

const samples = join(fixtureDir, '..', '..', '..', '.data', 'samples', 'sec');

describe('the SEC fixture manifest', () => {
  it('names exactly the blobs on disk, each hashing to its name', () => {
    const entries = fixtureManifest();
    expect(readdirSync(join(fixtureDir, 'blobs')).sort()).toEqual(
      entries.map((e) => e.sha256).sort(),
    );
    for (const entry of entries) {
      expect(toHex(sha256(fixtureBytes(entry.sha256)))).toBe(entry.sha256);
      expect(entry.url).toMatch(/^https:\/\/data\.sec\.gov\//);
      expect(entry.cutterVersion).toBe(1);
    }
  });

  it('stays under 500 KB in all', () => {
    const total = fixtureManifest().reduce((sum, e) => sum + fixtureBytes(e.sha256).length, 0);
    expect(total).toBeLessThan(500_000);
  });
});

// The cut is checked against the saved samples where they exist; the samples are not committed.
describe.skipIf(!existsSync(samples))('the cut from the saved samples', () => {
  it('reproduces every committed blob byte for byte from a sample with the recorded hash', () => {
    const entries = fixtureManifest();
    for (const [cik, concepts] of Object.entries(CUT_CONCEPTS)) {
      const source = readFileSync(join(samples, `companyfacts-CIK${cik}.json`));
      const cut = cutCompanyFacts(source.toString('utf8'), concepts);
      const entry = entries.find((e) => e.url.endsWith(`companyfacts/CIK${cik}.json`));
      expect(entry?.sourceSha256).toBe(toHex(sha256(source)));
      expect(toHex(sha256(new TextEncoder().encode(cut.text)))).toBe(entry?.sha256);
      const submissions = join(samples, `submissions-CIK${cik}.json`);
      if (existsSync(submissions)) {
        const text = cutSubmissions(readFileSync(submissions, 'utf8'), cut.accessions);
        const subEntry = entries.find((e) => e.url.endsWith(`submissions/CIK${cik}.json`));
        expect(toHex(sha256(new TextEncoder().encode(text)))).toBe(subEntry?.sha256);
      }
    }
  });
});

describe('the cut keeps the cases the tests rely on', () => {
  const apple = joinedFacts(normalizedFixture(APPLE));
  const tootsie = joinedFacts(normalizedFixture(TOOTSIE));

  it('Apple UnrecognizedTaxBenefits at 2012-09-29: 2,062,000,000 in 10-Ks, 2,100,000,000 in 10-Qs', () => {
    const values = apple
      .filter(
        (f) => f.slot.concept === 'us-gaap:UnrecognizedTaxBenefits' && f.slot.end === '2012-09-29',
      )
      .map((f) => `${f.filing.form}:${f.value}`);
    expect(new Set(values)).toEqual(
      new Set(['10-K:2062000000', '10-Q:2100000000', '8-K:2062000000']),
    );
  });

  it('Apple FY2019 diluted EPS before and after the 2020 four-for-one split', () => {
    const values = apple
      .filter(
        (f) =>
          f.slot.concept === 'us-gaap:EarningsPerShareDiluted' &&
          f.slot.start === '2018-09-30' &&
          f.slot.end === '2019-09-28',
      )
      .map((f) => f.value);
    expect(new Set(values)).toEqual(new Set(['11.89', '2.97']));
  });

  it('Apple AccountsPayableCurrent at 2017-09-30, changed in a later 10-K', () => {
    const values = apple
      .filter(
        (f) => f.slot.concept === 'us-gaap:AccountsPayableCurrent' && f.slot.end === '2017-09-30',
      )
      .map((f) => f.value);
    expect(new Set(values)).toEqual(new Set(['49049000000', '44242000000']));
  });

  it('Tootsie Roll cost of goods sold for the quarter ended 2013-06-29 tagged a day apart', () => {
    const starts = tootsie
      .filter(
        (f) =>
          f.slot.concept === 'us-gaap:CostOfGoodsSold' &&
          f.slot.end === '2013-06-29' &&
          f.slot.start !== '2013-01-01',
      )
      .map((f) => f.slot.start);
    expect(new Set(starts)).toEqual(new Set(['2013-03-31', '2013-04-01']));
  });

  it('negative values, kept as written', () => {
    const text = companyFactsText(TOOTSIE);
    const negative = tootsie.find((f) => f.value.startsWith('-'));
    expect(negative).toBeDefined();
    expect(text).toContain(`"val":${negative?.value ?? ''},`);
  });
});
