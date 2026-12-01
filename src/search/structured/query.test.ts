import { afterAll, describe, expect, it } from 'vitest';
import type { EntityKey } from '../../contracts/ids.ts';
import { openFixtureStore } from '../../../test/integration/answers/fixture-store.ts';
import { exactMetric, MAX_METRIC_SUGGESTIONS, resolveMetricName } from './metric.ts';
import { parseFactQuery } from './query.ts';

const { store, reader } = openFixtureStore();
afterAll(() => {
  store.close();
});

const apple = 'sec:cik:0000320193' as EntityKey;

describe('metric names', () => {
  it('match curated names and labels in any case, with spaces or hyphens', () => {
    for (const text of ['net_income', 'Net Income', 'net-income', ' NET INCOME ']) {
      const resolved = exactMetric(text);
      expect(resolved?.status === 'metric' ? resolved.metric.name : undefined).toBe('net_income');
    }
    const label = exactMetric('Net cash from operating activities');
    expect(label?.status === 'metric' ? label.metric.name : undefined).toBe('operating_cash_flow');
  });

  it('take a taxonomy:Tag concept as written, and nothing else exactly', () => {
    expect(exactMetric('us-gaap:Revenues')).toEqual({
      status: 'concept',
      concept: 'us-gaap:Revenues',
    });
    expect(exactMetric('cash flow from investing')).toBeUndefined();
  });

  it('take a bare tag only when the company reports exactly one concept with it', () => {
    expect(resolveMetricName(reader, 'unrecognizedtaxbenefits', apple)).toEqual({
      status: 'concept',
      concept: 'us-gaap:UnrecognizedTaxBenefits',
    });
  });

  it('turn other text into suggestions among concepts the company reports, never a pick', () => {
    const resolved = resolveMetricName(reader, 'cash from operations', apple);
    expect(resolved.status).toBe('unknown');
    const suggestions = resolved.status === 'unknown' ? resolved.suggestions : [];
    expect(suggestions).toContain('us-gaap:NetCashProvidedByUsedInOperatingActivities');
    expect(suggestions.length).toBeLessThanOrEqual(MAX_METRIC_SUGGESTIONS);
    const reported = new Set(reader.conceptsOf(apple));
    expect(suggestions.every((concept) => reported.has(concept))).toBe(true);
  });
});

describe('structured fact queries', () => {
  it('read entity, metric and period from the whole text', () => {
    expect(parseFactQuery(reader, 'AAPL revenue FY2023')).toEqual({
      entity: 'AAPL',
      metric: 'revenue',
      period: 'FY2023',
      known: null,
    });
    expect(parseFactQuery(reader, 'Apple net income fiscal year 2019')).toEqual({
      entity: 'Apple',
      metric: 'net income',
      period: 'fiscal year 2019',
      known: null,
    });
    expect(
      parseFactQuery(reader, 'Tootsie Roll Industries us-gaap:CostOfGoodsSold Q2 FY2013'),
    ).toEqual({
      entity: 'Tootsie Roll Industries',
      metric: 'us-gaap:CostOfGoodsSold',
      period: 'Q2 FY2013',
      known: null,
    });
  });

  it('read a trailing knowledge clause', () => {
    expect(parseFactQuery(reader, 'AAPL revenue FY2023 as reported')?.known).toBe('as_reported');
    expect(parseFactQuery(reader, 'AAPL revenue FY2023 as first reported')?.known).toBe(
      'as_reported',
    );
    expect(parseFactQuery(reader, 'AAPL revenue FY2023 known 2023-12-01')?.known).toBe(
      '2023-12-01',
    );
    expect(parseFactQuery(reader, 'AAPL revenue FY2023 as known on 2023-12-01')?.known).toBe(
      '2023-12-01',
    );
  });

  it('leave text that is not wholly entity, metric and period as free text', () => {
    for (const text of [
      'what was AAPL revenue FY2023',
      'AAPL revenue FY2023 please',
      'aapl revenue FY2023',
      'AAPL revenue',
      'AAPL cash flow FY2023',
      'Apple revenue FY2023 known yesterday',
      'AAPL total_assets as of 2023-12-01',
      'ability to repay',
    ]) {
      expect(parseFactQuery(reader, text)).toBeUndefined();
    }
  });
});
