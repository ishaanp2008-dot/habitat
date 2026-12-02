import {
  isPeriodClass,
  PERIOD_CLASSES,
  type ConceptId,
  type EntityKey,
  type FiscalLabel,
  type FiscalQuarter,
} from '../contracts/ids.ts';
import type { StoredSlot } from '../contracts/records.ts';
import type {
  FiscalPeriod,
  LabelBasis,
  LabelCheck,
  PeriodGroup,
  PeriodKey,
} from '../contracts/store.ts';
import type { ReadContext } from './context.ts';
import { labelSetAt } from './labels.ts';
import { int, optInt, slotFromRow, text, type Row } from './rows.ts';

const slotColumns = `s.id, s.entity, s.concept, s.unit, s.start_date, s.end_date, s.seq,
  l.fiscal_year AS l_year, l.class AS l_class, l.quarter AS l_quarter, l.basis AS l_basis,
  l.label_check AS l_check`;

interface LabelledSlot {
  readonly slot: StoredSlot;
  readonly label: FiscalLabel | null;
  readonly basis: LabelBasis | null;
  readonly check: LabelCheck | null;
}

function labelFromRow(row: Row): FiscalLabel | null {
  const year = optInt(row, 'l_year');
  if (year === null) {
    return null;
  }
  const periodClass = text(row, 'l_class');
  if (!isPeriodClass(periodClass)) {
    throw new TypeError(`unknown period class ${periodClass}`);
  }
  if (periodClass === 'instant') {
    return { fiscalYear: year, periodClass, quarter: int(row, 'l_quarter') as FiscalQuarter };
  }
  return { fiscalYear: year, periodClass };
}

function labelledSlot(row: Row): LabelledSlot {
  const label = labelFromRow(row);
  return {
    slot: slotFromRow(row),
    label,
    basis: label === null ? null : (text(row, 'l_basis') as LabelBasis),
    check: label === null ? null : (text(row, 'l_check') as LabelCheck),
  };
}

function groupId(item: LabelledSlot): string {
  const { slot, label } = item;
  const period =
    label === null
      ? `dates:${slot.start ?? ''}:${slot.end}`
      : `label:${String(label.fiscalYear)}:${label.periodClass}:${label.periodClass === 'instant' ? String(label.quarter) : ''}`;
  return `${slot.unit}\u0000${period}`;
}

// Rows arrive ordered by (unit, end, start, id), so the first slot of each group is its
// earliest-ending one and first-seen order is the documented group order.
function buildGroups(rows: readonly Row[]): PeriodGroup[] {
  const members = new Map<string, LabelledSlot[]>();
  for (const row of rows) {
    const item = labelledSlot(row);
    const id = groupId(item);
    const list = members.get(id);
    if (list === undefined) {
      members.set(id, [item]);
    } else {
      list.push(item);
    }
  }
  return [...members.values()].map((items) => {
    const [first, ...rest] = items as [LabelledSlot, ...LabelledSlot[]];
    const { slot, label } = first;
    const head = { entity: slot.entity, concept: slot.concept, unit: slot.unit };
    const slots = items.map((item) => item.slot);
    if (label === null) {
      const dates = { start: slot.start, end: slot.end };
      return { key: { ...head, period: { by: 'dates', dates } }, slots, basis: null, check: null };
    }
    const all = [first, ...rest];
    const basis: LabelBasis = all.some((item) => item.basis === 'extrapolated')
      ? 'extrapolated'
      : 'anchored';
    const checks = all.map((item) => item.check);
    const check: LabelCheck = checks.includes('disagrees')
      ? 'disagrees'
      : checks.includes('agrees')
        ? 'agrees'
        : 'unchecked';
    return { key: { ...head, period: { by: 'label', label } }, slots, basis, check };
  });
}

/**
 * The period groups of a company and concept, in one unit or all, ordered by `(unit, end, start)`
 * of each group's earliest-ending slot.
 */
export function readGroups(
  ctx: ReadContext,
  entity: EntityKey,
  concept: ConceptId,
  unit?: string,
): PeriodGroup[] {
  const filter = unit === undefined ? '' : 'AND s.unit = ?5';
  const params = unit === undefined ? [] : [unit];
  const rows = ctx.statements.all(
    `SELECT ${slotColumns} FROM slot s LEFT JOIN period_label l ON l.slot = s.id AND l.seq = ?4
     WHERE s.entity = ?1 AND s.concept = ?2 AND s.seq <= ?3 ${filter}
     ORDER BY s.unit, s.end_date, s.start_date, s.id`,
    entity,
    concept,
    ctx.seq,
    labelSetAt(ctx.statements, entity, ctx.seq),
    ...params,
  );
  return buildGroups(rows);
}

/** The group a period key names, or undefined when no slot of the snapshot falls in it. */
export function readGroup(ctx: ReadContext, key: PeriodKey): PeriodGroup | undefined {
  const where = 's.entity = ?1 AND s.concept = ?2 AND s.unit = ?3 AND s.seq <= ?4';
  const order = 'ORDER BY s.end_date, s.start_date, s.id';
  const join = 'period_label l ON l.slot = s.id AND l.seq = ?5';
  const labelSet = labelSetAt(ctx.statements, key.entity, ctx.seq);
  const { period } = key;
  const rows =
    period.by === 'label'
      ? ctx.statements.all(
          `SELECT ${slotColumns} FROM slot s JOIN ${join}
           WHERE ${where} AND l.fiscal_year = ?6 AND l.class = ?7 AND l.quarter IS ?8 ${order}`,
          key.entity,
          key.concept,
          key.unit,
          ctx.seq,
          labelSet,
          BigInt(period.label.fiscalYear),
          period.label.periodClass,
          period.label.periodClass === 'instant' ? BigInt(period.label.quarter) : null,
        )
      : ctx.statements.all(
          `SELECT ${slotColumns} FROM slot s LEFT JOIN ${join}
           WHERE ${where} AND l.slot IS NULL AND s.start_date IS ?6 AND s.end_date = ?7 ${order}`,
          key.entity,
          key.concept,
          key.unit,
          ctx.seq,
          labelSet,
          period.dates.start,
          period.dates.end,
        );
  return buildGroups(rows)[0];
}

const classOrder = (label: FiscalLabel): number => PERIOD_CLASSES.indexOf(label.periodClass);

/**
 * The labelled periods of a company over all its concepts, each with the dates of its
 * earliest-ending slot, ordered by `(dates.end, periodClass order)`, then fiscal year and quarter.
 */
export function readFiscalPeriods(ctx: ReadContext, entity: EntityKey): FiscalPeriod[] {
  const rows = ctx.statements.all(
    `SELECT ${slotColumns} FROM period_label l JOIN slot s ON s.id = l.slot
     WHERE l.entity = ? AND l.seq = ? AND s.seq <= ? ORDER BY s.end_date, s.start_date, s.id`,
    entity,
    labelSetAt(ctx.statements, entity, ctx.seq),
    ctx.seq,
  );
  const periods = new Map<string, FiscalPeriod>();
  for (const row of rows) {
    const item = labelledSlot(row);
    if (item.label === null) {
      continue;
    }
    const id = groupId({ ...item, slot: { ...item.slot, unit: '' } });
    if (!periods.has(id)) {
      periods.set(id, { label: item.label, dates: { start: item.slot.start, end: item.slot.end } });
    }
  }
  const quarter = (label: FiscalLabel): number =>
    label.periodClass === 'instant' ? label.quarter : 0;
  return [...periods.values()].sort(
    (a, b) =>
      (a.dates.end < b.dates.end ? -1 : a.dates.end > b.dates.end ? 1 : 0) ||
      classOrder(a.label) - classOrder(b.label) ||
      a.label.fiscalYear - b.label.fiscalYear ||
      quarter(a.label) - quarter(b.label),
  );
}
