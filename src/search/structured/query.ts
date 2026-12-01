import type { Known } from '../../contracts/store.ts';
import { parseIsoDate } from '../../core/date.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { resolveEntity } from './entity.ts';
import { exactMetric } from './metric.ts';
import { parsePeriod } from './period.ts';

/**
 * A free-text query that reads as one fact: the spans naming the entity, the metric and the
 * period, as written, and the knowledge bound if the query stated one.
 */
export interface FactQuery {
  readonly entity: string;
  readonly metric: string;
  readonly period: string;
  readonly known: Known | null;
}

/** Most words a period span may have (`fiscal year 2023`). */
const MAX_PERIOD_WORDS = 3;

function knowledgeSuffix(words: readonly string[]): { known: Known; length: number } | null {
  const lower = words.map((word) => word.toLowerCase());
  const tail = (n: number): string => lower.slice(-n).join(' ');
  if (tail(3) === 'as first reported') {
    return { known: 'as_reported', length: 3 };
  }
  if (tail(2) === 'as reported') {
    return { known: 'as_reported', length: 2 };
  }
  const date = parseIsoDate(words.at(-1) ?? '');
  if (!date.ok) {
    return null;
  }
  for (const lead of ['as known on', 'known on', 'known']) {
    const length = lead.split(' ').length + 1;
    if (lower.length > length && lower.slice(-length, -1).join(' ') === lead) {
      return { known: date.value, length };
    }
  }
  return null;
}

/**
 * Reads free text as `<entity> <metric> <period>`, optionally followed by a knowledge clause
 * (`as reported`, `as first reported`, `known 2020-01-31`, `known on ...`, `as known on ...`). The
 * whole text must be consumed: the entity is an exact identifier, upper-case ticker or full name
 * of one corpus entity (`resolveEntity` in `exact` mode), the metric a curated name or concept id
 * (`exactMetric`), the period a phrase of the period grammar. When no split of the words, or more
 * than one, reads that way, the text is not a fact query and the result is undefined; a sentence
 * that merely mentions a company, a metric and a year stays free text.
 */
export function parseFactQuery(reader: StoreReader, text: string): FactQuery | undefined {
  const all = text.trim().split(/\s+/);
  const suffix = knowledgeSuffix(all);
  const words = suffix === null ? all : all.slice(0, -suffix.length);
  const readings: FactQuery[] = [];
  for (let p = 1; p <= Math.min(MAX_PERIOD_WORDS, words.length - 2); p++) {
    const period = words.slice(-p).join(' ');
    if (parsePeriod(period) === undefined) {
      continue;
    }
    const rest = words.slice(0, -p);
    for (let split = 1; split < rest.length; split++) {
      const entity = rest.slice(0, split).join(' ');
      const metric = rest.slice(split).join(' ');
      if (
        exactMetric(metric) !== undefined &&
        resolveEntity(reader, entity, 'exact').status === 'found'
      ) {
        readings.push({ entity, metric, period, known: suffix?.known ?? null });
      }
    }
  }
  return readings.length === 1 ? readings[0] : undefined;
}
