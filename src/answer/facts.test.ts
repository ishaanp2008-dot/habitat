import { afterAll, describe, expect, it } from 'vitest';
import type { FactAnswer } from '../contracts/envelope.ts';
import type { NotFound } from '../contracts/errors.ts';
import type { Decimal, IsoDate } from '../contracts/ids.ts';
import type { Known } from '../contracts/store.ts';
import { subtractDecimals } from '../core/decimal.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import { readFacts } from './facts.ts';
import type { AnswerItem } from './items.ts';

// Every expectation below is a value in the committed SEC fixtures (Apple and Tootsie Roll).
const { store, reader } = openFixtureStore();
afterAll(() => {
  store.close();
});

function read(
  entities: string[],
  metrics: string[],
  periods: string[],
  known: Known = 'latest',
  hindsight = false,
): AnswerItem[] {
  const items = readFacts(reader, { entities, metrics, periods, known, hindsight });
  if (!items.ok) {
    throw new Error(items.error.message);
  }
  return items.value;
}

function fact(item: AnswerItem | undefined): FactAnswer {
  if (item?.kind !== 'fact') {
    throw new Error(`expected a fact, got ${JSON.stringify(item)}`);
  }
  return item.fact;
}

function missing(item: AnswerItem | undefined): NotFound {
  if (item?.kind !== 'not_found') {
    throw new Error(`expected a not-found answer, got ${JSON.stringify(item)}`);
  }
  return item.notFound;
}

// A knowledge bound written as a plain string: a calendar date, latest or as_reported.
const one = (entity: string, metric: string, period: string, known = 'latest') =>
  read([entity], [metric], [period], known as Known)[0];

describe('fact cells', () => {
  it('come back in request order: each entity, then each metric, then each period', () => {
    const items = read(['AAPL', 'Microsoft'], ['revenue', 'net_income'], ['FY2022', 'FY2023']);
    const queries = items.map((item) =>
      item.kind === 'fact'
        ? `${item.fact.metric ?? ''} ${item.fact.period.end}`
        : item.kind === 'not_found'
          ? item.notFound.query
          : '',
    );
    expect(queries).toEqual([
      'revenue 2022-09-24',
      'revenue 2023-09-30',
      'net_income 2022-09-24',
      'net_income 2023-09-30',
      'Microsoft revenue FY2022',
      'Microsoft revenue FY2023',
      'Microsoft net_income FY2022',
      'Microsoft net_income FY2023',
    ]);
  });

  it('read the head of the period group with its source filing and the tag used', () => {
    const revenue = fact(one('AAPL', 'revenue', 'FY2023'));
    expect(revenue.value).toBe('383285000000');
    expect(revenue.concept).toBe('us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(revenue.source.accession).toBe('0000320193-23-000106');
    expect(revenue.source.url).toBe(
      'https://www.sec.gov/Archives/edgar/data/320193/000032019323000106/0000320193-23-000106-index.htm',
    );
    expect(revenue.period.label).toEqual({ fiscalYear: 2023, periodClass: 'FY' });
    expect(revenue.laterValueExists).toBeNull();
  });

  it('read a raw concept and the latest fiscal year when asked', () => {
    const raw = fact(one('AAPL', 'us-gaap:NetIncomeLoss', 'FY2023'));
    expect(raw.metric).toBeNull();
    expect(raw.value).toBe('96995000000');
    expect(fact(one('AAPL', 'total assets', 'latest')).period.end).toBe('2026-09-26');
    const cover = fact(one('AAPL', 'shares_outstanding', 'latest'));
    expect(cover.period).toMatchObject({ label: null, start: null, end: '2026-10-23' });
  });

  it('read a balance metric at the fiscal year end and at a date within 7 days', () => {
    expect(fact(one('AAPL', 'total_assets', 'FY2023')).period.label).toEqual({
      fiscalYear: 2023,
      periodClass: 'instant',
      quarter: 4,
    });
    expect(fact(one('AAPL', 'total_assets', '2023-10-03')).period.end).toBe('2023-09-30');
  });

  it('count value changes only up to the knowledge bound', () => {
    expect(fact(one('AAPL', 'accounts_payable', 'FY2017', '2018-01-01')).changes.changed).toBe(0);
    expect(fact(one('AAPL', 'accounts_payable', 'FY2017')).changes).toEqual({
      confirmed: 3,
      rounding: 0,
      rescaled: 0,
      changed: 1,
    });
  });

  it('flag a rescale counted at the bound', () => {
    const eps = fact(one('AAPL', 'eps_diluted', 'FY2019'));
    expect(eps.changes.rescaled).toBe(1);
    expect(eps.flags).toEqual(['rescaled']);
  });

  it('list the date variants of a group, both starts of a quarter tagged a day apart', () => {
    const cost = fact(one('Tootsie Roll', 'us-gaap:CostOfGoodsSold', 'Q2 2013'));
    expect(cost.period.variants).toEqual([
      { start: '2013-03-31', end: '2013-06-29' },
      { start: '2013-04-01', end: '2013-06-29' },
    ]);
  });

  it('say whether a later value exists only when hindsight is asked for', () => {
    const [then] = read(['AAPL'], ['accounts_payable'], ['FY2017'], 'as_reported', true);
    expect(fact(then).laterValueExists).toBe(true);
    const [now] = read(['AAPL'], ['accounts_payable'], ['FY2017'], 'latest', true);
    expect(fact(now).laterValueExists).toBe(false);
  });
});

describe('tag choice', () => {
  it('takes the first candidate with a value at the bound, and names a different value as a conflict', () => {
    const early = fact(one('Tootsie Roll', 'cost_of_revenue', 'Q1 2017', '2017-06-01'));
    expect(early.concept).toBe('us-gaap:CostOfGoodsSold');
    expect(early.conflicts).toEqual([]);
    const later = fact(one('Tootsie Roll', 'cost_of_revenue', 'Q1 2017'));
    expect(later.concept).toBe('us-gaap:CostOfRevenue');
    expect(later.flags).toEqual(['tag_conflict']);
    expect(later.conflicts).toEqual([{ concept: 'us-gaap:CostOfGoodsSold', value: '65416000' }]);
  });

  it('as reported, takes the tag filed first and compares only within that filing', () => {
    const first = fact(one('Tootsie Roll', 'cost_of_revenue', 'Q1 2017', 'as_reported'));
    expect(first.concept).toBe('us-gaap:CostOfGoodsSold');
    expect(first.value).toBe('65416000');
    expect(first.source.filed).toBe('2017-05-05');
    expect(first.conflicts).toEqual([]);
  });
});

const zero = '0' as Decimal;
const day = (text: string): IsoDate => text as IsoDate;

describe('derived quarters', () => {
  it('derive as reported from the first filing of each input', () => {
    const q2 = fact(one('AAPL', 'operating_cash_flow', 'Q2 2023', 'as_reported'));
    expect(q2.value).toBe('28560000000');
    expect(q2.source.filed).toBe('2023-05-05');
  });

  it('are not reported at a bound before both inputs were filed', () => {
    expect(missing(one('AAPL', 'operating_cash_flow', 'Q2 2023', '2023-04-15'))).toMatchObject({
      code: 'after_coverage',
      detail: { lastDate: '2023-04-15' },
    });
  });

  it('subtract two heads read at the same bound and cite both', () => {
    const q2 = fact(one('AAPL', 'operating_cash_flow', 'Q2 2023'));
    expect(q2.flags).toEqual(['derived']);
    const [h1, q1] = q2.derived?.inputs ?? [];
    expect(q2.derived?.op).toBe('h1_minus_q1');
    expect(h1?.periodClass).toBe('H1');
    expect(q1?.periodClass).toBe('Q1');
    expect(q2.value).toBe(subtractDecimals(h1?.value ?? zero, q1?.value ?? zero));
    expect(q2.id).toBe(`${h1?.id ?? ''}-${q1?.id ?? ''}`);
    expect(q2.period).toMatchObject({ start: '2023-01-01', end: '2023-04-01' });
  });

  it('say a later value exists when an input was restated after the bound', () => {
    // Both inputs of the third quarter of fiscal 2017 were restated in the next year's 10-Qs.
    const then = fact(
      read(['AAPL'], ['operating_cash_flow'], ['Q3 2017'], day('2017-09-01'), true)[0],
    );
    expect(then.value).toBe('8363000000');
    expect(then.laterValueExists).toBe(true);
    const now = fact(read(['AAPL'], ['operating_cash_flow'], ['Q3 2017'], 'latest', true)[0]);
    expect(now.value).toBe('8672000000');
    expect(now.laterValueExists).toBe(false);
  });

  it('are never made for per-share values: the year-to-date fact is offered instead', () => {
    const q4 = missing(one('AAPL', 'eps_diluted', 'Q4 2023'));
    expect(q4.code).toBe('only_year_to_date');
    expect(q4.family).toBe('in_coverage');
    expect(q4.code === 'only_year_to_date' ? q4.detail.yearToDate : undefined).toMatchObject({
      periodClass: 'FY',
      value: '6.13',
      end: '2023-09-30',
    });
  });
});

describe('the not-found order', () => {
  it('reports the entity first, before the metric or period is looked at', () => {
    expect(missing(one('Microsoft', 'no such metric', 'FY2023'))).toEqual({
      family: 'coverage',
      code: 'outside_corpus',
      query: 'Microsoft no such metric FY2023',
      detail: { nearNames: [] },
    });
    expect(missing(one('CFR Part', 'revenue', 'FY2023')).code).toBe('ambiguous_entity');
  });

  it('suggests reported concepts for an unknown metric', () => {
    const unknown = missing(one('AAPL', 'cash from operations', 'FY2023'));
    expect(unknown.code).toBe('unknown_metric');
    expect(unknown.family).toBe('in_coverage');
  });

  it('places a period outside coverage as a coverage statement, never as absence', () => {
    expect(missing(one('AAPL', 'revenue', 'FY2001'))).toMatchObject({
      family: 'coverage',
      code: 'before_coverage',
      detail: { floor: '2009-06-27' },
    });
    expect(missing(one('AAPL', 'revenue', 'FY2031'))).toMatchObject({
      family: 'coverage',
      code: 'after_coverage',
      detail: { lastDate: '2026-09-26' },
    });
    expect(missing(one('AAPL', 'total_assets', '2001-01-01')).code).toBe('before_coverage');
    expect(missing(one('AAPL', 'total_assets', '2027-01-01')).code).toBe('after_coverage');
  });

  it('answers no_such_period inside coverage with nearest ends known at the bound', () => {
    const latest = missing(one('AAPL', 'total_assets', '2023-10-15'));
    expect(latest).toMatchObject({ family: 'in_coverage', code: 'no_such_period' });
    expect(latest.code === 'no_such_period' && latest.detail.nearestPeriodEnds).toEqual([
      '2023-07-01',
      '2023-09-30',
      '2023-12-30',
    ]);
    const then = missing(one('AAPL', 'total_assets', '2023-10-15', '2023-12-01'));
    expect(then.code === 'no_such_period' && then.detail.nearestPeriodEnds).toEqual([
      '2023-04-01',
      '2023-07-01',
      '2023-09-30',
    ]);
    expect(missing(one('AAPL', 'net_income', 'Q1 2007')).code).toBe('no_such_period');
  });

  it('says a period held in the snapshot but not yet filed at the bound is after what was known then', () => {
    const early = missing(one('AAPL', 'revenue', 'FY2023', '2023-10-01'));
    expect(early).toEqual({
      family: 'coverage',
      code: 'after_coverage',
      query: 'AAPL revenue FY2023',
      detail: { lastDate: '2023-10-01' },
    });
    expect(missing(one('AAPL', 'revenue', 'latest', '2000-01-01')).code).toBe('after_coverage');
  });

  it('says the source holds no value when no candidate tag has the period', () => {
    expect(missing(one('AAPL', 'long_term_debt', 'FY2010', '2020-01-01')).code).toBe(
      'not_tagged_in_source',
    );
    expect(missing(one('AAPL', 'cost_of_revenue', 'FY2023'))).toEqual({
      family: 'coverage',
      code: 'not_tagged_in_source',
      query: 'AAPL cost_of_revenue FY2023',
      detail: {
        tagsTried: [
          'us-gaap:CostOfGoodsAndServicesSold',
          'us-gaap:CostOfRevenue',
          'us-gaap:CostOfGoodsSold',
        ],
      },
    });
  });
});

describe('input errors', () => {
  it.each([
    [['AAPL'], ['revenue'], ['FY2023', 'the year 2023'], /not a period/],
    [['AAPL'], ['revenue'], ['Q5 2024'], /not a period/],
  ])('fail the request: %j %j %j', (entities, metrics, periods, message) => {
    const result = readFacts(reader, {
      entities,
      metrics,
      periods,
      known: 'latest',
      hindsight: false,
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error.code).toBe('E_BAD_INPUT');
    expect(result.ok ? '' : result.error.message).toMatch(message);
  });
});

describe('cells of a cross product that do not fit every row', () => {
  it('read a date asked of a duration metric as the duration ending near it, the fiscal year first', () => {
    const items = read(['AAPL'], ['revenue', 'total_assets'], ['FY2023', '2023-09-30']);
    expect(items.map((item) => [fact(item).metric, fact(item).value])).toEqual([
      ['revenue', '383285000000'],
      ['revenue', '383285000000'],
      ['total_assets', '352583000000'],
      ['total_assets', '352583000000'],
    ]);
    expect(fact(one('AAPL', 'revenue', '2023-10-05')).period.label).toEqual({
      fiscalYear: 2023,
      periodClass: 'FY',
    });
    // A third-quarter end closes both Q3 and 9M: the shorter one is read.
    const q3 = fact(one('AAPL', 'revenue', '2023-07-01'));
    expect(q3.period.label).toEqual({ fiscalYear: 2023, periodClass: 'Q3' });
    expect(q3.period.start).toBe('2023-04-02');
  });

  it('place a date no duration ends near like any other period', () => {
    const between = missing(one('AAPL', 'revenue', '2023-08-15'));
    expect(between).toMatchObject({ family: 'in_coverage', code: 'no_such_period' });
    expect(between.code === 'no_such_period' && between.detail.nearestPeriodEnds).toEqual([
      '2023-04-01',
      '2023-07-01',
      '2023-09-30',
    ]);
    expect(missing(one('AAPL', 'revenue', '2031-01-01')).code).toBe('after_coverage');
  });

  it('answer a regulation part named as a company as outside the facts corpus, and read the rest', () => {
    const [part, apple] = read(['12 CFR Part 1026', 'AAPL'], ['revenue'], ['FY2023']);
    expect(missing(part)).toEqual({
      family: 'coverage',
      code: 'outside_corpus',
      query: '12 CFR Part 1026 revenue FY2023',
      detail: { nearNames: [] },
    });
    expect(fact(apple).value).toBe('383285000000');
  });
});

describe('no look-ahead in a bounded read', () => {
  it('cites only filings made by the bound', () => {
    const bound = '2019-01-01' as IsoDate;
    for (const item of read(
      ['AAPL'],
      ['revenue', 'net_income', 'total_assets', 'operating_cash_flow'],
      ['FY2017', 'Q2 2018', 'latest'],
      bound,
    )) {
      if (item.kind === 'fact') {
        expect(item.fact.source.filed <= bound).toBe(true);
        for (const input of item.fact.derived?.inputs ?? []) {
          expect(input.filed <= bound).toBe(true);
        }
      }
    }
  });
});
