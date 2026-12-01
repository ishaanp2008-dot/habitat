import { describe, expect, it } from 'vitest';
import type { ConceptId, EntityKey, IsoDate } from '../../contracts/ids.ts';
import type { SlotDraft } from '../../contracts/records.ts';
import { periodKeyOf, periodKeyText } from './period-key.ts';

const slot = (start: string | null, end: string, unit = 'USD'): SlotDraft => ({
  entity: 'sec:cik:0000098677' as EntityKey,
  concept: 'us-gaap:CostOfGoodsSold' as ConceptId,
  unit,
  start: start as IsoDate | null,
  end: end as IsoDate,
});

const q2 = { fiscalYear: 2013, periodClass: 'Q2' } as const;

describe('period keys', () => {
  it('give two date variants of one labelled quarter the same key', () => {
    const a = slot('2013-03-31', '2013-06-29');
    const b = slot('2013-04-01', '2013-06-29');
    expect(periodKeyOf(a, q2)).toEqual(periodKeyOf(b, q2));
    expect(periodKeyText(a, q2)).toBe(periodKeyText(b, q2));
  });

  it('key an unlabelled slot by its exact dates, a group of one', () => {
    const a = slot('2013-03-31', '2013-06-29');
    const b = slot('2013-04-01', '2013-06-29');
    expect(periodKeyOf(a, null).period).toEqual({
      by: 'dates',
      dates: { start: '2013-03-31', end: '2013-06-29' },
    });
    expect(periodKeyText(a, null)).not.toBe(periodKeyText(b, null));
  });

  it('tell labels, units and instant quarters apart', () => {
    const a = slot(null, '2013-12-31');
    const i4 = { fiscalYear: 2013, periodClass: 'instant', quarter: 4 } as const;
    const i3 = { fiscalYear: 2013, periodClass: 'instant', quarter: 3 } as const;
    expect(periodKeyText(a, i4)).not.toBe(periodKeyText(a, i3));
    expect(periodKeyText(a, i4)).not.toBe(periodKeyText(slot(null, '2013-12-31', 'EUR'), i4));
    expect(periodKeyText(a, i4)).not.toBe(periodKeyText(a, null));
  });
});
