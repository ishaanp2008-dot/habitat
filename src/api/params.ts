import type { z } from 'zod';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';

/**
 * Longest query string accepted, in characters as sent (percent-encoded). Checked before the query
 * is parsed, and below Node's 16 KiB header limit so an oversized query gets a problem document
 * rather than a dropped connection.
 */
export const MAX_QUERY_STRING_CHARS = 8192;

/**
 * How one query parameter becomes a tool-input field. `text` and `list` pass strings through;
 * `int` turns plain decimal digits into a number and refuses anything else, naming the
 * parameter; `bool` turns `true` and `false` into booleans and passes anything else through as
 * a string so the schema rejects it.
 */
export interface ParamSpec {
  readonly field: string;
  readonly kind: 'text' | 'list' | 'int' | 'bool';
}

/** The query parameters of one route, by parameter name. */
export type ParamTable = Readonly<Record<string, ParamSpec>>;

const text = (field: string): ParamSpec => ({ field, kind: 'text' });
const list = (field: string): ParamSpec => ({ field, kind: 'list' });
const int = (field: string): ParamSpec => ({ field, kind: 'int' });

/** `GET /v1/facts`. Lists repeat their parameter: `entities=AAPL&entities=MSFT`. */
export const FACTS_PARAMS: ParamTable = {
  entities: list('entities'),
  metrics: list('metrics'),
  periods: list('periods'),
  known: text('known'),
  hindsight: { field: 'hindsight', kind: 'bool' },
  snapshot: text('snapshot'),
  max_tokens: int('max_tokens'),
};

/** `GET /v1/search`. The query text is `q`. */
export const SEARCH_PARAMS: ParamTable = {
  q: text('query'),
  entity: text('entity'),
  valid: text('valid'),
  known: text('known'),
  k: int('k'),
  snapshot: text('snapshot'),
  max_tokens: int('max_tokens'),
};

/** `GET /v1/passages`. */
export const PASSAGE_PARAMS: ParamTable = {
  citation: text('citation'),
  id: text('id'),
  valid: text('valid'),
  known: text('known'),
  snapshot: text('snapshot'),
  max_tokens: int('max_tokens'),
};

/** `GET /v1/history`. */
export const HISTORY_PARAMS: ParamTable = {
  entity: text('entity'),
  metric: text('metric'),
  period: text('period'),
  citation: text('citation'),
  known: text('known'),
  cursor: text('cursor'),
  limit: int('limit'),
  snapshot: text('snapshot'),
};

/** `GET /v1/status`. */
export const STATUS_PARAMS: ParamTable = { snapshot: text('snapshot') };

const digits = /^(?:0|[1-9]\d*)$/;

function convert(kind: ParamSpec['kind'], value: string): unknown {
  if (kind === 'int' && digits.test(value)) {
    return Number(value);
  }
  if (kind === 'bool' && (value === 'true' || value === 'false')) {
    return value === 'true';
  }
  return value;
}

function badInput(message: string): HabitatError {
  return { code: ErrorCode.E_BAD_INPUT, message };
}

/**
 * Turns a raw query string (without `?`, form-encoded) into the fields of a tool input, by
 * `table`. Refuses an unknown parameter, a repeated parameter that is not a list, and a number
 * parameter that is not plain decimal digits, naming it. Ranges are not checked here; the tool's
 * schema does that.
 */
export function readParams(
  query: string,
  table: ParamTable,
): Result<Record<string, unknown>, HabitatError> {
  const params = new URLSearchParams(query);
  const fields: Record<string, unknown> = {};
  for (const name of new Set(params.keys())) {
    const spec = Object.hasOwn(table, name) ? table[name] : undefined;
    if (spec === undefined) {
      const known = Object.keys(table).join(', ');
      return err(badInput(`unknown parameter ${JSON.stringify(name)}; this route takes ${known}`));
    }
    const values = params.getAll(name);
    if (spec.kind === 'list') {
      fields[spec.field] = values;
      continue;
    }
    const [value, ...rest] = values;
    if (value === undefined || rest.length > 0) {
      return err(badInput(`parameter ${JSON.stringify(name)} is given more than once`));
    }
    if (spec.kind === 'int' && !digits.test(value)) {
      return err(
        badInput(`${name}: expected a whole number in plain digits, got ${JSON.stringify(value)}`),
      );
    }
    fields[spec.field] = convert(spec.kind, value);
  }
  return ok(fields);
}

function describe(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String).join('.');
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

/**
 * Validates `fields` with a tool's input schema, the same schema the MCP tools use. When every
 * issue is `too_big` (over a hard cap) the error is `E_CAP_EXCEEDED`; any other issue makes it
 * `E_BAD_INPUT`. The message lists up to three issues on one line.
 */
export function validate<Schema extends z.ZodType>(
  schema: Schema,
  fields: Readonly<Record<string, unknown>>,
): Result<z.output<Schema>, HabitatError> {
  const parsed = schema.safeParse(fields);
  if (parsed.success) {
    return ok(parsed.data);
  }
  const { issues } = parsed.error;
  const code = issues.every((issue) => issue.code === 'too_big')
    ? ErrorCode.E_CAP_EXCEEDED
    : ErrorCode.E_BAD_INPUT;
  const shown = issues.slice(0, 3).map(describe);
  const more = issues.length > 3 ? `; and ${String(issues.length - 3)} more` : '';
  return err({ code, message: `${shown.join('; ')}${more}` });
}
