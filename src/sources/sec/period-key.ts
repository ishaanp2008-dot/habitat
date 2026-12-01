import type { FiscalLabel } from '../../contracts/ids.ts';
import type { SlotDraft } from '../../contracts/records.ts';
import type { PeriodKey } from '../../contracts/store.ts';

/**
 * The period key of a slot: by its label when it has one, so that date variants of one period
 * (within 7 days, which labelling guarantees) share a key; otherwise by its exact dates, a group
 * of one.
 */
export function periodKeyOf(slot: SlotDraft, label: FiscalLabel | null): PeriodKey {
  const { entity, concept, unit } = slot;
  return label === null
    ? {
        entity,
        concept,
        unit,
        period: { by: 'dates', dates: { start: slot.start, end: slot.end } },
      }
    : { entity, concept, unit, period: { by: 'label', label } };
}

/**
 * A period key as one string: equal for two slots exactly when their period keys are equal. For
 * grouping in maps; not a format any answer shows.
 */
export function periodKeyText(slot: SlotDraft, label: FiscalLabel | null): string {
  const key = periodKeyOf(slot, label);
  const head = [key.entity, key.concept, key.unit];
  const { period } = key;
  if (period.by === 'dates') {
    return [...head, 'dates', period.dates.start ?? '', period.dates.end].join('|');
  }
  const quarter = period.label.periodClass === 'instant' ? String(period.label.quarter) : '';
  return [
    ...head,
    'label',
    String(period.label.fiscalYear),
    period.label.periodClass,
    quarter,
  ].join('|');
}
