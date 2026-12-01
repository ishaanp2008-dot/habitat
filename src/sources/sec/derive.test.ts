import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { APPLE, joinedFacts, normalizedFixture } from '../../../test/fixtures/sec/load.ts';
import type { FactInput } from '../../contracts/envelope.ts';
import type { Accession, Decimal, IsoDate, PeriodClass, RecordId } from '../../contracts/ids.ts';
import { addDecimals, parseDecimal } from '../../core/decimal.ts';
import { deriveQuarters, isCurrencyUnit } from './derive.ts';

function dec(input: string): Decimal {
  const parsed = parseDecimal(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a decimal`);
  }
  return parsed.value;
}

function head(periodClass: PeriodClass, start: string, end: string, value: string): FactInput {
  return {
    id: periodClass.padStart(64, '0') as RecordId,
    periodClass,
    start: start as IsoDate,
    end: end as IsoDate,
    value: dec(value),
    accession: '0000000001-24-000001' as Accession,
    filed: end as IsoDate,
  };
}

// Apple's fiscal 2023 operating cash flow as its own focus 10-Q and 10-K state it.
function appleOperatingCashFlow(): FactInput[] {
  const wanted = ['Q1', 'H1', '9M', 'FY'];
  const facts = joinedFacts(normalizedFixture(APPLE)).filter(
    (f) =>
      f.slot.concept === 'us-gaap:NetCashProvidedByUsedInOperatingActivities' &&
      f.label?.label.fiscalYear === 2023 &&
      wanted.includes(f.label.label.periodClass) &&
      f.filing.fy === 2023,
  );
  return wanted.flatMap((cls) => {
    const fact = facts.find((f) => f.label?.label.periodClass === cls);
    return fact === undefined || fact.slot.start === null
      ? []
      : [
          {
            id: fact.slotId,
            periodClass: cls as PeriodClass,
            start: fact.slot.start,
            end: fact.slot.end,
            value: fact.value,
            accession: fact.filing.accession,
            filed: fact.filing.filed,
          },
        ];
  });
}

describe('deriveQuarters on Apple operating cash flow, filed only year to date', () => {
  const heads = appleOperatingCashFlow();

  it('finds Q1, H1, 9M and FY heads in the fixture, and no filed Q2 or Q3', () => {
    expect(heads.map((h) => h.periodClass)).toEqual(['Q1', 'H1', '9M', 'FY']);
  });

  it('derives Q2 = H1 - Q1, Q3 = 9M - H1 and Q4 = FY - 9M with both inputs cited', () => {
    const derived = deriveQuarters(heads, 'USD');
    const byClass = new Map(heads.map((h) => [h.periodClass, h]));
    const value = (cls: PeriodClass): bigint => BigInt(byClass.get(cls)?.value ?? '0');
    expect(derived.map((d) => [d.periodClass, d.derivedFrom.op])).toEqual([
      ['Q2', 'h1_minus_q1'],
      ['Q3', '9m_minus_h1'],
      ['Q4', 'fy_minus_9m'],
    ]);
    expect(derived.map((d) => BigInt(d.value))).toEqual([
      value('H1') - value('Q1'),
      value('9M') - value('H1'),
      value('FY') - value('9M'),
    ]);
    const [q2] = derived;
    expect(q2?.derivedFrom.inputs).toEqual([byClass.get('H1'), byClass.get('Q1')]);
    expect(q2?.start).toBe('2023-01-01');
    expect(q2?.end).toBe('2023-04-01');
  });
});

describe('deriveQuarters rules', () => {
  const q1 = head('Q1', '2023-01-01', '2023-03-31', '100.5');
  const h1 = head('H1', '2023-01-01', '2023-06-30', '250');

  it('derives nothing when the quarter was filed itself', () => {
    const q2 = head('Q2', '2023-04-01', '2023-06-30', '149.5');
    expect(deriveQuarters([q1, h1, q2], 'USD')).toEqual([]);
  });

  it('derives nothing when an input is missing', () => {
    expect(deriveQuarters([h1], 'USD')).toEqual([]);
  });

  it('never derives a per-share value or a share count', () => {
    expect(isCurrencyUnit('USD/shares')).toBe(false);
    expect(isCurrencyUnit('shares')).toBe(false);
    expect(deriveQuarters([q1, h1], 'USD/shares')).toEqual([]);
    expect(deriveQuarters([q1, h1], 'shares')).toEqual([]);
  });

  it('derives nothing from inputs that start more than 7 days apart', () => {
    const lateQ1 = head('Q1', '2023-01-09', '2023-03-31', '100');
    expect(deriveQuarters([lateQ1, h1], 'USD')).toEqual([]);
  });

  it('derives nothing when the subtrahend does not end before the minuend', () => {
    const early = head('H1', '2023-01-01', '2023-03-30', '250');
    const sameEnd = head('H1', '2023-01-01', '2023-03-31', '250');
    expect(deriveQuarters([q1, early], 'USD')).toEqual([]);
    expect(deriveQuarters([q1, sameEnd], 'USD')).toEqual([]);
  });

  it('derives nothing from heads of two fiscal years mixed together', () => {
    const nextQ1 = head('Q1', '2024-01-01', '2024-03-31', '90');
    const nextH1 = head('H1', '2024-01-01', '2024-06-29', '200');
    expect(deriveQuarters([q1, h1, nextQ1, nextH1], 'USD')).toEqual([]);
    expect(deriveQuarters([q1, h1, nextQ1], 'USD')).toEqual([]);
    expect(deriveQuarters([nextQ1, nextH1], 'USD').map((d) => d.value)).toEqual(['110']);
  });

  it('keeps negative values and fractions exact', () => {
    const negative = head('Q1', '2023-01-01', '2023-03-31', '-0.25');
    expect(deriveQuarters([negative, h1], 'EUR')[0]?.value).toBe('250.25');
  });

  const decimal = fc
    .tuple(fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }), fc.integer({ min: 0, max: 6 }))
    .map(([units, scale]) => {
      const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
      const point = digits.length - scale;
      const text = `${units < 0n ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? '.' : ''}${digits.slice(point)}`;
      return dec(text);
    });

  it('gives a derived quarter that plus its subtrahend equals its minuend', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        const [derived] = deriveQuarters(
          [head('Q1', '2023-01-01', '2023-03-31', a), head('H1', '2023-01-01', '2023-06-30', b)],
          'USD',
        );
        expect(derived && addDecimals(derived.value, a)).toBe(b);
      }),
      { seed: 20261202, numRuns: 200 },
    );
  });
});
