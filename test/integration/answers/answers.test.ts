import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Envelope } from '../../../src/contracts/envelope.ts';
import { COVERAGE_CODES, type HabitatError } from '../../../src/contracts/errors.ts';
import { factsInput, passageInput, searchInput } from '../../../src/contracts/tools.ts';
import type { Result } from '../../../src/core/result.ts';
import { renderCompact } from '../../../src/answer/compact.ts';
import { serializeEnvelope } from '../../../src/answer/serialize.ts';
import { createAnswerService } from '../../../src/answer/service.ts';
import { openFixtureStore } from './fixture-store.ts';
import { goldenRequests } from './requests.ts';

// Real questions, end to end: the committed fixtures go through the real SEC and eCFR adapters
// into a working store, and every answer below is read back through the answer service.
const fixtures = openFixtureStore();
afterAll(() => {
  fixtures.store.close();
});
const service = createAnswerService(fixtures.reader, { embedder: null });

function envelope(result: Result<Envelope, HabitatError>): Envelope {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const facts = (input: Record<string, unknown>): Envelope =>
  envelope(service.facts(factsInput.parse(input)));

describe('fact questions', () => {
  it("Apple's fiscal 2023 revenue is the 10-K value, with its dates and filing", () => {
    const answer = facts({ entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] });
    expect(renderCompact(answer).split('\n')[1]).toBe(
      'AAPL revenue FY2023 (2022-09-25..2023-09-30) = 383285000000 USD | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled',
    );
  });

  it('accounts payable at the end of fiscal 2017 as first reported differs from the latest value', () => {
    const first = facts({
      entities: ['Apple'],
      metrics: ['accounts payable'],
      periods: ['FY2017'],
      known: 'as_reported',
    });
    const latest = facts({
      entities: ['Apple'],
      metrics: ['accounts payable'],
      periods: ['FY2017'],
    });
    expect(first.facts[0]).toMatchObject({
      value: '49049000000',
      source: { form: '10-K', filed: '2017-11-03' },
      changes: { changed: 0 },
    });
    expect(latest.facts[0]).toMatchObject({
      value: '44242000000',
      source: { form: '10-K', filed: '2018-11-05' },
      changes: { confirmed: 3, changed: 1 },
    });
  });

  it('a second-quarter operating cash flow is derived from H1 minus Q1 and cites both', () => {
    const answer = facts({
      entities: ['AAPL'],
      metrics: ['operating_cash_flow'],
      periods: ['Q2 2023'],
    });
    const [fact] = answer.facts;
    expect(fact?.flags).toEqual(['derived']);
    expect(fact?.value).toBe('28560000000');
    expect(
      fact?.derived?.inputs.map((input) => [input.periodClass, input.value, input.accession]),
    ).toEqual([
      ['H1', '62565000000', '0000320193-23-000064'],
      ['Q1', '34005000000', '0000320193-23-000006'],
    ]);
  });

  it('a Tootsie Roll quarter tagged a day apart in two filings is one period with both date variants', () => {
    const answer = facts({
      entities: ['Tootsie Roll'],
      metrics: ['us-gaap:CostOfGoodsSold'],
      periods: ['Q2 2013'],
    });
    expect(answer.facts[0]?.period).toMatchObject({
      label: { fiscalYear: 2013, periodClass: 'Q2' },
      end: '2013-06-29',
      variants: [
        { start: '2013-03-31', end: '2013-06-29' },
        { start: '2013-04-01', end: '2013-06-29' },
      ],
    });
  });

  it('a company outside the corpus, a period before coverage and an ambiguous name are told apart', () => {
    const answer = facts({
      entities: ['Microsoft', 'Apple', 'CFR Part'],
      metrics: ['revenue'],
      periods: ['FY2005'],
    });
    expect(answer.facts).toEqual([]);
    expect(answer.notFound.map((n) => [n.family, n.code, n.query])).toEqual([
      ['coverage', 'outside_corpus', 'Microsoft revenue FY2005'],
      ['coverage', 'before_coverage', 'Apple revenue FY2005'],
      ['in_coverage', 'ambiguous_entity', 'CFR Part revenue FY2005'],
    ]);
    const [outside, before, ambiguous] = answer.notFound;
    expect(outside?.detail).toEqual({ nearNames: [] });
    expect(before?.detail).toEqual({ floor: '2009-06-27' });
    expect(ambiguous?.detail).toEqual({
      candidates: [
        { key: 'ecfr:12:1026', name: '12 CFR Part 1026' },
        { key: 'ecfr:31:1010', name: '31 CFR Part 1010' },
      ],
    });
  });

  it('a name that shares a word with a company held is outside the corpus, never that company', () => {
    const answer = facts({
      entities: ['Apple Hospitality', 'Apple Bank', 'Industries', 'Tootsie Roll'],
      metrics: ['revenue'],
      periods: ['FY2020'],
    });
    const apple = { key: 'sec:cik:0000320193', name: 'Apple Inc.' };
    expect(answer.notFound.map((n) => [n.code, n.query, n.detail])).toEqual([
      ['outside_corpus', 'Apple Hospitality revenue FY2020', { nearNames: [apple] }],
      ['outside_corpus', 'Apple Bank revenue FY2020', { nearNames: [apple] }],
      [
        'outside_corpus',
        'Industries revenue FY2020',
        { nearNames: [{ key: 'sec:cik:0000098677', name: 'TOOTSIE ROLL INDUSTRIES INC' }] },
      ],
    ]);
    expect(answer.facts.map((fact) => fact.entity.key)).toEqual(['sec:cik:0000098677']);
  });

  it('a table mixing fiscal labels and a date reads every cell', () => {
    const answer = facts({
      entities: ['AAPL'],
      metrics: ['revenue', 'total_assets'],
      periods: ['FY2023', '2023-09-30'],
    });
    expect(answer.notFound).toEqual([]);
    expect(answer.facts.map((fact) => [fact.metric, fact.period.end, fact.value])).toEqual([
      ['revenue', '2023-09-30', '383285000000'],
      ['revenue', '2023-09-30', '383285000000'],
      ['total_assets', '2023-09-30', '352583000000'],
      ['total_assets', '2023-09-30', '352583000000'],
    ]);
  });

  it('every coverage statement is filed in the coverage family, and nothing else is', () => {
    const answer = facts({
      entities: ['AAPL', 'Tootsie Roll', 'Microsoft'],
      metrics: ['revenue', 'cost_of_revenue', 'eps_diluted', 'total_assets'],
      periods: ['FY2001', 'Q1 2007', 'Q4 2023', 'FY2031'],
      known: '2023-10-01',
    });
    expect(answer.notFound.length).toBeGreaterThan(0);
    for (const missing of answer.notFound) {
      const coverage = (COVERAGE_CODES as readonly string[]).includes(missing.code);
      expect(missing.family).toBe(coverage ? 'coverage' : 'in_coverage');
    }
  });
});

describe('regulation questions', () => {
  const read = (valid: string): Envelope =>
    envelope(service.passage(passageInput.parse({ citation: '12 CFR 1026.43', valid })));

  it('12 CFR 1026.43 reads the old text the day before its amendment and the new text from that day', () => {
    const before = read('2021-02-28').passages[0];
    const after = read('2021-03-01').passages[0];
    expect(before?.validity).toEqual({
      from: '2021-02-05',
      fromIsFloor: false,
      to: '2021-03-01',
      currentAsOf: null,
    });
    expect(after?.validity).toEqual({
      from: '2021-03-01',
      fromIsFloor: false,
      to: null,
      currentAsOf: '2026-11-27',
    });
    expect(before?.id).not.toBe(after?.id);
    expect(before?.text).not.toBe(after?.text);
  });

  it('a section of a covered part that the snapshot never held is outside the corpus, not absent', () => {
    const answer = envelope(service.passage(passageInput.parse({ citation: '12 CFR 1026.1' })));
    expect(answer.passages).toEqual([]);
    expect(answer.notFound).toEqual([
      {
        family: 'coverage',
        code: 'outside_corpus',
        query: '12 CFR 1026.1',
        detail: { nearNames: [{ key: 'ecfr:12:1026', name: '12 CFR Part 1026' }] },
      },
    ]);
  });

  it('a free-text question finds the section by its words', async () => {
    const answer = envelope(
      await service.search(searchInput.parse({ query: 'ability to repay qualified mortgage' })),
    );
    expect(answer.hits[0]?.ref).toBe('12 CFR 1026.43');
  });
});

describe('golden envelopes', () => {
  const second = openFixtureStore();
  afterAll(() => {
    second.store.close();
  });
  const again = createAnswerService(second.reader, { embedder: null });

  it.each(goldenRequests)(
    '%s matches its pinned bytes, from two separately built stores',
    (name, input) => {
      const golden = readFileSync(join(import.meta.dirname, 'golden', `${name}.golden`), 'utf8');
      expect(serializeEnvelope(envelope(service.facts(input)))).toBe(golden);
      expect(serializeEnvelope(envelope(again.facts(input)))).toBe(golden);
    },
  );
});
