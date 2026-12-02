import type { HabitatError } from '../contracts/errors.ts';
import type {
  FactRow,
  GroupHead,
  HistoryPage,
  HistoryRow,
  Known,
  PageRequest,
  PeriodGroup,
  PeriodKey,
} from '../contracts/store.ts';
import { PAGE_SIZE } from '../contracts/tools.ts';
import { sha256, toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { ReadContext } from './context.ts';
import { countChanges, foldValues } from './head.ts';
import { readGroup } from './read-groups.ts';
import { assertionFromRow, filingFromRow, idBytes } from './rows.ts';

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
