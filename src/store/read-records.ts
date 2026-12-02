import type { Accession, ConceptId, EntityKey } from '../contracts/ids.ts';
import type {
  StoredConcept,
  StoredCoverage,
  StoredEntity,
  StoredFiling,
} from '../contracts/records.ts';
import type { ReadContext } from './context.ts';
import { conceptFromRow, coverageFromRow, entityFromRow, filingFromRow, text } from './rows.ts';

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
