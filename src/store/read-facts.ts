import type { HabitatError } from '../contracts/errors.ts';
import {
  isPeriodClass,
  PERIOD_CLASSES,
  type Accession,
  type ConceptId,
  type EntityKey,
  type FiscalLabel,
  type FiscalQuarter,
} from '../contracts/ids.ts';
import type {
  StoredConcept,
  StoredCoverage,
  StoredEntity,
  StoredFiling,
  StoredSlot,
} from '../contracts/records.ts';
import type {
  FactRow,
  FiscalPeriod,
  GroupHead,
  HistoryPage,
  HistoryRow,
  Known,
  LabelBasis,
  LabelCheck,
  PageRequest,
  PeriodGroup,
  PeriodKey,
} from '../contracts/store.ts';
import { PAGE_SIZE } from '../contracts/tools.ts';
import { sha256, toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { ReadContext } from './context.ts';
import { countChanges, foldValues } from './head.ts';
import { labelSetAt } from './labels.ts';
import {
  assertionFromRow,
  conceptFromRow,
  coverageFromRow,
  entityFromRow,
  filingFromRow,
  idBytes,
  int,
  optInt,
  slotFromRow,
  text,
  type Row,
} from './rows.ts';

/** The current version of an entity at the snapshot: the greatest `(asOf, id)` with `seq <= n`. */
export function readEntity(ctx: ReadContext, key: EntityKey): StoredEntity | undefined {
  const row = ctx.statements.get1(
    'SELECT * FROM entity WHERE key = ? AND seq <= ? ORDER BY as_of DESC, id DESC LIMIT 1',
    key,
    ctx.seq,
  );
  return row === undefined ? undefined : entityFromRow(row);
}

/** The current version of every entity, in key order. */
export function readEntities(ctx: ReadContext): StoredEntity[] {
  return ctx.statements
    .all(
      `SELECT * FROM entity e WHERE e.seq <= ?1 AND NOT EXISTS (
         SELECT 1 FROM entity f WHERE f.key = e.key AND f.seq <= ?1
           AND (f.as_of > e.as_of OR (f.as_of = e.as_of AND f.id > e.id)))
       ORDER BY e.key`,
      ctx.seq,
    )
    .map(entityFromRow);
}

/** The current version of a concept. */
export function readConcept(ctx: ReadContext, key: ConceptId): StoredConcept | undefined {
  const row = ctx.statements.get1(
    'SELECT * FROM concept WHERE key = ? AND seq <= ? ORDER BY as_of DESC, id DESC LIMIT 1',
    key,
    ctx.seq,
  );
  return row === undefined ? undefined : conceptFromRow(row);
}

/** The concepts with at least one assertion for `entity`, in key order. */
export function readConceptsOf(ctx: ReadContext, entity: EntityKey): ConceptId[] {
  return ctx.statements
    .all(
      `SELECT DISTINCT s.concept FROM slot s JOIN assertion a ON a.slot = s.id
       WHERE s.entity = ? AND a.seq <= ? ORDER BY s.concept`,
      entity,
      ctx.seq,
    )
    .map((row) => text(row, 'concept') as ConceptId);
}

/** The filing with this accession. */
export function readFiling(ctx: ReadContext, accession: Accession): StoredFiling | undefined {
  const row = ctx.statements.get1(
    'SELECT * FROM filing WHERE accession = ? AND seq <= ?',
    accession,
    ctx.seq,
  );
  return row === undefined ? undefined : filingFromRow(row);
}

/** The current coverage statement of each kind for `scope`, ordered by kind. */
export function readCoverage(ctx: ReadContext, scope: EntityKey): StoredCoverage[] {
  return ctx.statements
    .all(
      `SELECT * FROM coverage c WHERE c.scope = ?1 AND c.seq <= ?2 AND NOT EXISTS (
         SELECT 1 FROM coverage d WHERE d.scope = c.scope AND d.kind = c.kind AND d.seq <= ?2
           AND (d.as_of > c.as_of OR (d.as_of = c.as_of AND d.id > c.id)))
       ORDER BY c.kind`,
      scope,
      ctx.seq,
    )
    .map(coverageFromRow);
}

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

/** Every assertion of a group with its slot and filing, in read order. */
function factRows(ctx: ReadContext, group: PeriodGroup): FactRow[] {
  const slots = new Map(group.slots.map((slot) => [slot.id as string, slot]));
  const marks = group.slots.map(() => '?').join(', ');
  const rows = ctx.statements.all(
    `SELECT a.id AS a_id, a.slot AS a_slot, a.value AS a_value, a.filing AS a_filing,
       a.seq AS a_seq, f.id AS f_id, f.accession AS f_accession, f.cik AS f_cik,
       f.form AS f_form, f.filed AS f_filed, f.accepted AS f_accepted,
       f.report_date AS f_report_date, f.report_date_from AS f_report_date_from, f.fy AS f_fy,
       f.fp AS f_fp, f.seq AS f_seq
     FROM assertion a JOIN filing f ON f.id = a.filing
     WHERE a.seq <= ? AND a.slot IN (${marks})
     ORDER BY f.filed, f.accepted, f.accession, a.id`,
    ctx.seq,
    ...group.slots.map((slot) => idBytes(slot.id)),
  );
  return rows.map((row) => {
    const assertion = assertionFromRow(row, 'a_');
    const slot = slots.get(assertion.slot);
    if (slot === undefined) {
      throw new TypeError(`assertion ${assertion.id} cites a slot outside its group`);
    }
    return { assertion, slot, filing: filingFromRow(row, 'f_') };
  });
}

function knownRows(rows: readonly FactRow[], known: Known): readonly FactRow[] {
  if (known === 'as_reported') {
    return rows.slice(0, 1);
  }
  return known === 'latest' ? rows : rows.filter((row) => row.filing.filed <= known);
}

function readHistoryRows(ctx: ReadContext, group: PeriodGroup, known: Known): HistoryRow[] {
  const rows = knownRows(factRows(ctx, group), known);
  const values = rows.map((row) => row.assertion.value);
  const steps = foldValues(values, group.key.unit);
  return rows.map((row, index) => {
    const step = steps[index] ?? { class: 'first', head: index };
    return { ...row, class: step.class, head: values[step.head] ?? row.assertion.value };
  });
}

/** The head of a group at `known`, with the class counts of every later assertion up to it. */
export function readHead(ctx: ReadContext, key: PeriodKey, known: Known): GroupHead | undefined {
  const group = readGroup(ctx, key);
  if (group === undefined) {
    return undefined;
  }
  const rows = knownRows(factRows(ctx, group), known);
  const steps = foldValues(
    rows.map((row) => row.assertion.value),
    group.key.unit,
  );
  const last = steps.at(-1);
  const head = last === undefined ? undefined : rows[last.head];
  return head === undefined ? undefined : { group, head, changes: countChanges(steps) };
}

// Built from an explicit tuple so the tag does not depend on the property order of `key`.
function cursorTag(ctx: ReadContext, key: PeriodKey, known: Known): string {
  const { period } = key;
  const periodFields =
    period.by === 'label'
      ? [
          String(period.label.fiscalYear),
          period.label.periodClass,
          period.label.periodClass === 'instant' ? String(period.label.quarter) : '',
        ]
      : [period.dates.start ?? '', period.dates.end];
  const tuple = [ctx.info.id, key.entity, key.concept, key.unit, period.by, ...periodFields, known];
  const query = JSON.stringify(tuple);
  return toHex(sha256(new TextEncoder().encode(query))).slice(0, 16);
}

function badCursor(message: string): HabitatError {
  return { code: 'E_BAD_CURSOR', message: `E_BAD_CURSOR: ${message}` };
}

/**
 * One page of a group's history up to `known`. A cursor names an offset and the query and
 * snapshot it belongs to, so a cursor from any other query fails with `E_BAD_CURSOR`. A limit
 * outside 1 to `PAGE_SIZE` fails with `E_BAD_INPUT`. A key that names no group has no rows.
 */
export function readHistory(
  ctx: ReadContext,
  key: PeriodKey,
  known: Known,
  page: PageRequest,
): Result<HistoryPage, HabitatError> {
  if (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > PAGE_SIZE) {
    const message = `E_BAD_INPUT: a page holds 1 to ${String(PAGE_SIZE)} rows.`;
    return err({ code: 'E_BAD_INPUT', message });
  }
  const tag = cursorTag(ctx, key, known);
  let offset = 0;
  if (page.cursor !== null) {
    const match = /^(0|[1-9]\d{0,8})\.([0-9a-f]{16})$/.exec(page.cursor);
    if (match?.[2] !== tag) {
      return err(badCursor('the cursor does not belong to this query and snapshot.'));
    }
    offset = Number(match[1]);
  }
  const group = readGroup(ctx, key);
  const rows = group === undefined ? [] : readHistoryRows(ctx, group, known);
  if (offset > rows.length) {
    return err(badCursor('the cursor points past the end of this history.'));
  }
  const end = offset + page.limit;
  const nextCursor = end < rows.length ? `${String(end)}.${tag}` : null;
  return ok({ rows: rows.slice(offset, end), nextCursor });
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
