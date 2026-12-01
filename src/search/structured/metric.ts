import { parseConceptId, type ConceptId, type EntityKey } from '../../contracts/ids.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { METRICS, type Metric } from '../../sources/sec/metrics.ts';

/** Most concepts an `unknown_metric` answer suggests. */
export const MAX_METRIC_SUGGESTIONS = 5;

/**
 * What a metric name resolved to: a metric of the curated map, one concept asked for directly,
 * or nothing, with concepts the company reports whose text matches the name's words.
 */
export type MetricResolution =
  | { readonly status: 'metric'; readonly metric: Metric }
  | { readonly status: 'concept'; readonly concept: ConceptId }
  | { readonly status: 'unknown'; readonly suggestions: readonly ConceptId[] };

const metricKey = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

/**
 * The curated metric or the concept a name states exactly: a metric name or label in any case,
 * with spaces or hyphens for underscores (`net income`, `operating_cash_flow`), or a
 * `taxonomy:Tag` concept id. Anything else is undefined; no text search is involved.
 */
export function exactMetric(text: string): MetricResolution | undefined {
  const key = metricKey(text);
  const metric = METRICS.find((m) => m.name === key || metricKey(m.label) === key);
  if (metric !== undefined) {
    return { status: 'metric', metric };
  }
  const concept = parseConceptId(text.trim());
  return concept.ok ? { status: 'concept', concept: concept.value } : undefined;
}

/**
 * Resolves a metric name for one company, trying in order: the curated metric map and
 * `taxonomy:Tag` ids (`exactMetric`); a bare tag (`Revenues`) equal, ignoring case, to the tag of
 * exactly one concept the company reports; and otherwise a full-text search of concept labels and
 * descriptions limited to concepts the company reports. That search never picks a concept: its
 * best matches come back as suggestions with an `unknown` status.
 */
export function resolveMetricName(
  reader: StoreReader,
  text: string,
  entity: EntityKey,
): MetricResolution {
  const exact = exactMetric(text);
  if (exact !== undefined) {
    return exact;
  }
  const reported = reader.conceptsOf(entity);
  const tag = text.trim().toLowerCase();
  const byTag = reported.filter(
    (concept) => concept.slice(concept.indexOf(':') + 1).toLowerCase() === tag,
  );
  const [only, ...others] = byTag;
  if (only !== undefined && others.length === 0) {
    return { status: 'concept', concept: only };
  }
  const terms = reader.lexicalTerms(text);
  const suggestions = reader
    .searchConcepts({ terms, mode: 'or', limit: MAX_METRIC_SUGGESTIONS, entity })
    .map((hit) => hit.concept);
  return { status: 'unknown', suggestions };
}
