import type { EntityLabels } from '../contracts/store.ts';
import { toHex } from '../core/hash.ts';
import type { StatementCache } from './context.ts';
import { blob, idBytes, int, optInt, text } from './rows.ts';

/**
 * The commit whose label set of `entity` a read of commit `seq` uses: the greatest set written at
 * or before `seq`. 0 when the entity has none by then, which no label row carries.
 */
export function labelSetAt(statements: StatementCache, entity: string, seq: bigint): bigint {
  const row = statements.get1(
    'SELECT max(seq) AS seq FROM label_set WHERE entity = ? AND seq <= ?',
    entity,
    seq,
  );
  return row === undefined || row.seq === null ? 0n : BigInt(int(row, 'seq'));
}

const labelText = (parts: readonly (string | number | null)[]): string =>
  parts.map((part) => (part === null ? '' : String(part))).join('|');

// The labels of one set by slot, each written as one string so that two sets compare by value.
function heldSet(statements: StatementCache, entity: string, seq: bigint): Map<string, string> {
  const rows = statements.all(
    `SELECT slot, fiscal_year, class, quarter, basis, label_check FROM period_label
     WHERE entity = ? AND seq = ?`,
    entity,
    seq,
  );
  return new Map(
    rows.map((row) => [
      toHex(blob(row, 'slot')),
      labelText([
        int(row, 'fiscal_year'),
        text(row, 'class'),
        optInt(row, 'quarter'),
        text(row, 'basis'),
        text(row, 'label_check'),
      ]),
    ]),
  );
}

function sameSet(held: ReadonlyMap<string, string>, set: EntityLabels): boolean {
  return (
    held.size === set.labels.length &&
    set.labels.every(({ slot, label, basis, check }) => {
      const quarter = label.periodClass === 'instant' ? label.quarter : null;
      const written = labelText([label.fiscalYear, label.periodClass, quarter, basis, check]);
      return held.get(slot) === written;
    })
  );
}

/**
 * Writes each entity's set of labels as of commit `at`, which reads of `at` and later commits use
 * until a later set is written. A set equal to the one the entity already has at `at` writes
 * nothing; a set already written at `at` is replaced. A label naming a slot the store does not
 * hold (through the schema's foreign key) or a slot of another entity throws, and the caller rolls
 * the commit back. Each changed set is stored in full at its commit, so `period_label` grows with
 * the number of commits that change an entity's labels times the labels per entity.
 */
export function writeLabels(
  statements: StatementCache,
  sets: readonly EntityLabels[],
  at: bigint,
): void {
  const insert = statements.get(
    `INSERT INTO period_label (slot, seq, entity, fiscal_year, class, quarter, basis, label_check)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const set of sets) {
    const { entity } = set;
    if (sameSet(heldSet(statements, entity, labelSetAt(statements, entity, at)), set)) {
      continue;
    }
    statements.get('DELETE FROM period_label WHERE entity = ? AND seq = ?').run(entity, at);
    statements.get('INSERT OR IGNORE INTO label_set (entity, seq) VALUES (?, ?)').run(entity, at);
    for (const { slot, label, basis, check } of set.labels) {
      const owner = statements.get1('SELECT entity FROM slot WHERE id = ?', idBytes(slot));
      if (owner !== undefined && text(owner, 'entity') !== entity) {
        throw new RangeError(`slot ${slot} belongs to ${text(owner, 'entity')}, not ${entity}`);
      }
      const quarter = label.periodClass === 'instant' ? BigInt(label.quarter) : null;
      insert.run(
        idBytes(slot),
        at,
        entity,
        BigInt(label.fiscalYear),
        label.periodClass,
        quarter,
        basis,
        check,
      );
    }
  }
}
