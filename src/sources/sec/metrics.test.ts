import { describe, expect, it } from 'vitest';
import type { ConceptId, Decimal } from '../../contracts/ids.ts';
import { parseConceptId } from '../../contracts/ids.ts';
import {
  METRICS,
  findMetric,
  metricMapHash,
  resolveMetric,
  unitMatches,
  type Metric,
} from './metrics.ts';

const PINNED_HASH = '900e389c30bc62f2a3991ab88b599bd1acd6ef725514992a08d69a871937b566';

describe('the metric map', () => {
  it('holds about 25 metrics with unique names, in name order', () => {
    const names = METRICS.map((m) => m.name);
    expect(names.length).toBeGreaterThanOrEqual(24);
    expect(names.length).toBeLessThanOrEqual(30);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(names);
  });

  it('lists each metric with valid, distinct candidate concepts', () => {
    for (const metric of METRICS) {
      expect(metric.candidates.length).toBeGreaterThan(0);
      expect(new Set(metric.candidates).size).toBe(metric.candidates.length);
      for (const concept of metric.candidates) {
        expect(parseConceptId(concept).ok).toBe(true);
      }
    }
  });

  it.each([
    'revenue',
    'net_income',
    'total_assets',
    'total_liabilities',
    'stockholders_equity',
    'cash',
    'operating_income',
    'operating_cash_flow',
    'capital_expenditure',
    'eps_diluted',
    'eps_basic',
    'shares_outstanding',
    'research_and_development',
    'gross_profit',
    'cost_of_revenue',
    'long_term_debt',
    'dividends_per_share',
  ])('includes %s', (name) => {
    expect(findMetric(name)).toBeDefined();
  });

  it('puts the current revenue tag before the one retired in 2018', () => {
    const candidates = findMetric('revenue')?.candidates ?? [];
    expect(
      candidates.indexOf(
        'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax' as ConceptId,
      ),
    ).toBe(0);
    expect(candidates).toContain('us-gaap:SalesRevenueNet');
  });

  it('has a pinned hash; changing the map must change this test on purpose', () => {
    expect(metricMapHash()).toBe(PINNED_HASH);
    expect(metricMapHash(METRICS)).toBe(PINNED_HASH);
  });

  it('has a hash that changes with any candidate, its position or a metric', () => {
    const at = METRICS.findIndex((m) => m.name === 'revenue');
    const revenue = METRICS[at];
    if (revenue === undefined) {
      throw new Error('test setup: no revenue metric');
    }
    const replace = (metric: Metric): Metric[] => METRICS.map((m, i) => (i === at ? metric : m));
    const reordered = replace({ ...revenue, candidates: [...revenue.candidates].reverse() });
    const dropped = replace({ ...revenue, candidates: revenue.candidates.slice(1) });
    expect(metricMapHash(reordered)).not.toBe(PINNED_HASH);
    expect(metricMapHash(dropped)).not.toBe(PINNED_HASH);
    expect(metricMapHash(METRICS.slice(1))).not.toBe(PINNED_HASH);
  });
});

describe('unitMatches', () => {
  it.each([
    ['currency', 'USD', true],
    ['currency', 'USD/shares', false],
    ['per_share', 'USD/shares', true],
    ['per_share', 'shares', false],
    ['shares', 'shares', true],
    ['shares', 'pure', false],
  ] as const)('%s accepts %s: %s', (kind, unit, expected) => {
    expect(unitMatches(kind, unit)).toBe(expected);
  });
});

describe('resolveMetric', () => {
  const revenue = findMetric('revenue');
  if (revenue === undefined) {
    throw new Error('test setup: no revenue metric');
  }
  const [first, second, third] = revenue.candidates;
  const holding =
    (values: Partial<Record<string, string>>) =>
    (concept: ConceptId): Decimal | undefined =>
      values[concept] as Decimal | undefined;

  it('takes the first candidate that holds a value', () => {
    const result = resolveMetric(revenue, holding({ [second ?? '']: '5', [third ?? '']: '5' }));
    expect(result).toEqual({ found: true, concept: second, value: '5', conflicts: [] });
  });

  it('reports a later candidate whose value changed, in priority order', () => {
    const result = resolveMetric(
      revenue,
      holding({ [first ?? '']: '7', [second ?? '']: '7', [third ?? '']: '6' }),
    );
    expect(result).toEqual({
      found: true,
      concept: first,
      value: '7',
      conflicts: [{ concept: third, value: '6' }],
    });
  });

  // The value-change table: `confirmed` and `rounding` are no conflict; `rescaled` and `changed`
  // are, and so is a one-significant-digit value against a 20% revision.
  it.each([
    ['2062000000', '2100000000', false],
    ['2100000000', '2062000000', false],
    ['11.89', '12', false],
    ['7', '7', false],
    ['2000000000', '2400000000', true],
    ['0.45', '0.5', true],
    ['2062000000', '2062000', true],
    ['2062000000', '-2062000000', true],
  ] as const)('with %s chosen, a later %s is a conflict: %s', (chosen, later, conflict) => {
    const result = resolveMetric(
      revenue,
      holding({ [first ?? '']: chosen, [second ?? '']: later }),
    );
    expect(result.found && result.conflicts).toEqual(
      conflict ? [{ concept: second, value: later }] : [],
    );
  });

  it('lists every candidate as tried when none holds a value', () => {
    expect(resolveMetric(revenue, holding({}))).toEqual({
      found: false,
      tried: revenue.candidates,
    });
  });
});
