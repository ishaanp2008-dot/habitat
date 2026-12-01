import type { HabitatError } from '../contracts/errors.ts';
import type { StoredEntity } from '../contracts/records.ts';
import type { Known, StoreReader } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import { resolveEntity, type EntityResolution } from '../search/structured/entity.ts';
import { resolveMetricName, type MetricResolution } from '../search/structured/metric.ts';
import { parsePeriod, type PeriodSpec } from '../search/structured/period.ts';
import { readCell, type Cell } from './fact-cell.ts';
import type { AnswerItem } from './items.ts';

/** A table of facts to read: every entity by every metric by every period, as given. */
export interface FactTable {
  readonly entities: readonly string[];
  readonly metrics: readonly string[];
  readonly periods: readonly string[];
  readonly known: Known;
  readonly hindsight: boolean;
}

/**
 * Resolves names once per request: an entity name once, a metric name once per company, so a
 * table of 200 cells does not repeat the same lookups.
 */
export class CellResolver {
  readonly #reader: StoreReader;
  readonly #entities = new Map<string, EntityResolution>();
  readonly #metrics = new Map<string, MetricResolution>();

  /** A resolver over one snapshot. */
  constructor(reader: StoreReader) {
    this.#reader = reader;
  }

  /** The cell for one entity, metric and period as given; fails with `E_BAD_INPUT` for a period outside the grammar. */
  cell(entity: string, metric: string, period: string): Result<Cell, HabitatError> {
    const spec: PeriodSpec | undefined = parsePeriod(period);
    if (spec === undefined) {
      return err({
        code: 'E_BAD_INPUT',
        message: `E_BAD_INPUT: ${JSON.stringify(period)} is not a period; use FY2023, Q2 2024, H1 2024, 9M 2024, a date YYYY-MM-DD or latest.`,
      });
    }
    let resolved = this.#entities.get(entity);
    if (resolved === undefined) {
      resolved = resolveEntity(this.#reader, entity, 'field');
      this.#entities.set(entity, resolved);
    }
    const metricOf = (company: StoredEntity): MetricResolution => {
      const key = `${company.key}\u0000${metric}`;
      let found = this.#metrics.get(key);
      if (found === undefined) {
        found = resolveMetricName(this.#reader, metric, company.key);
        this.#metrics.set(key, found);
      }
      return found;
    };
    return ok({
      query: `${entity} ${metric} ${period}`,
      entity: resolved,
      metric: metricOf,
      period: spec,
    });
  }
}

/**
 * Reads a fact table cell by cell in request order (each entity, then each metric, then each
 * period) and returns one item per cell: the fact, or the not-found answer that says why there is
 * none. Quarters may be derived. Fails only on a period outside the grammar, the first one met.
 */
export function readFacts(
  reader: StoreReader,
  table: FactTable,
): Result<AnswerItem[], HabitatError> {
  const resolver = new CellResolver(reader);
  const read = { reader, known: table.known, hindsight: table.hindsight, allowDerived: true };
  const items: AnswerItem[] = [];
  for (const entity of table.entities) {
    for (const metric of table.metrics) {
      for (const period of table.periods) {
        const cell = resolver.cell(entity, metric, period);
        if (!cell.ok) {
          return cell;
        }
        const value = readCell(read, cell.value);
        items.push(
          value.kind === 'fact'
            ? { kind: 'fact', fact: value.fact }
            : { kind: 'not_found', notFound: value.notFound },
        );
      }
    }
  }
  return ok(items);
}
