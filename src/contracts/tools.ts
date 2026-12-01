import { z } from 'zod';
import { parseIsoDate } from '../core/date.ts';
import type { Result } from '../core/result.ts';
import type { Envelope, StatusAnswer } from './envelope.ts';
import { parseRecordId } from './ids.ts';

/** Most cells (entities x metrics x periods) one facts request may ask for. */
export const MAX_FACT_CELLS = 200;
/**
 * Most content terms a lexical search uses. Search keeps the first 16 stems of the query after
 * stop stems are dropped; the rest are ignored, so the cost of one query is bounded.
 */
export const MAX_SEARCH_TERMS = 16;
/** Most hits a search may ask for. */
export const MAX_SEARCH_K = 50;
/** Hits returned when a search does not set `k`. */
export const DEFAULT_SEARCH_K = 10;
/** Longest query, name, citation or cursor accepted, in characters. */
export const MAX_QUERY_CHARS = 512;
/** Most rows in one page of history. */
export const PAGE_SIZE = 200;
/** Largest token budget a request may set (estimated tokens). */
export const MAX_TOKENS_CEILING = 8000;
/** Smallest token budget a request may set. */
export const MIN_TOKENS = 100;
/** The token budget when a request does not set one. */
export const DEFAULT_MAX_TOKENS = 2000;
/** Most citations one submitted answer may carry. */
export const MAX_CITATIONS = 20;

function parsed<T>(parse: (input: string) => Result<T, unknown>, message: string) {
  return (input: string, ctx: z.RefinementCtx<string>): T => {
    const result = parse(input);
    if (result.ok) {
      return result.value;
    }
    ctx.issues.push({ code: 'custom', message, input });
    return z.NEVER;
  };
}

const text = z.string().min(1).max(MAX_QUERY_CHARS);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .transform(parsed(parseIsoDate, 'expected a calendar date YYYY-MM-DD'));

const recordId = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform(parsed(parseRecordId, 'expected a record id'));

/** A snapshot id in full (64 hex) or short (its first 12); the server resolves the short form. */
const snapshotRef = z.string().regex(/^[0-9a-f]{12}(?:[0-9a-f]{52})?$/);

// A union that fails reports only "Invalid input"; each says what it accepts instead.
const knownFact = z
  .union([z.enum(['latest', 'as_reported']), isoDate], {
    error: 'expected latest, as_reported or a calendar date YYYY-MM-DD',
  })
  .default('latest');
const knownPassage = z
  .union([z.literal('latest'), isoDate], {
    error: 'expected latest or a calendar date YYYY-MM-DD',
  })
  .default('latest');
const maxTokens = z.int().min(MIN_TOKENS).max(MAX_TOKENS_CEILING).default(DEFAULT_MAX_TOKENS);
const names = z.array(text).min(1).max(MAX_FACT_CELLS);

/**
 * Input of `habitat_search`. Over-limit values fail with a `too_big` issue; the transports turn
 * `too_big` into `E_CAP_EXCEEDED` and every other issue into `E_BAD_INPUT`.
 */
export const searchInput = z.strictObject({
  query: text,
  entity: text.optional(),
  valid: isoDate.optional(),
  known: knownPassage,
  k: z.int().min(1).max(MAX_SEARCH_K).default(DEFAULT_SEARCH_K),
  snapshot: snapshotRef.optional(),
  max_tokens: maxTokens,
});

/** Input of `habitat_facts`. The product of the three list lengths is at most `MAX_FACT_CELLS`. */
export const factsInput = z
  .strictObject({
    entities: names,
    metrics: names,
    periods: names,
    known: knownFact,
    hindsight: z.boolean().default(false),
    snapshot: snapshotRef.optional(),
    max_tokens: maxTokens,
  })
  .check((ctx) => {
    const { entities, metrics, periods } = ctx.value;
    const cells = entities.length * metrics.length * periods.length;
    if (cells > MAX_FACT_CELLS) {
      ctx.issues.push({
        code: 'too_big',
        origin: 'number',
        maximum: MAX_FACT_CELLS,
        inclusive: true,
        input: cells,
        message: `at most ${String(MAX_FACT_CELLS)} cells (entities x metrics x periods)`,
      });
    }
  });

/** Input of `habitat_passage`: exactly one of `citation` and `id`. */
export const passageInput = z
  .strictObject({
    citation: text.optional(),
    id: recordId.optional(),
    valid: isoDate.optional(),
    known: knownPassage,
    snapshot: snapshotRef.optional(),
    max_tokens: maxTokens,
  })
  .refine((input) => (input.citation === undefined) !== (input.id === undefined), {
    message: 'give exactly one of citation and id',
  });

/**
 * Input of `habitat_history`: either `entity`, `metric` and `period` together (a period group),
 * or `citation` alone (a section's versions).
 */
export const historyInput = z
  .strictObject({
    entity: text.optional(),
    metric: text.optional(),
    period: text.optional(),
    citation: text.optional(),
    known: knownFact,
    cursor: text.optional(),
    limit: z.int().min(1).max(PAGE_SIZE).default(PAGE_SIZE),
    snapshot: snapshotRef.optional(),
  })
  .refine(
    (input) => {
      const cell = [input.entity, input.metric, input.period].filter((v) => v !== undefined);
      return input.citation === undefined ? cell.length === 3 : cell.length === 0;
    },
    { message: 'give entity, metric and period together, or citation alone' },
  );

/** Input of `habitat_status`. */
export const statusInput = z.strictObject({ snapshot: snapshotRef.optional() });

/** The validated input of `habitat_search`, defaults filled in. */
export type SearchInput = z.output<typeof searchInput>;
/** The validated input of `habitat_facts`, defaults filled in. */
export type FactsInput = z.output<typeof factsInput>;
/** The validated input of `habitat_passage`, defaults filled in. */
export type PassageInput = z.output<typeof passageInput>;
/** The validated input of `habitat_history`, defaults filled in. */
export type HistoryInput = z.output<typeof historyInput>;
/** The validated input of `habitat_status`. */
export type StatusInput = z.output<typeof statusInput>;

/** What each tool returns in `structuredContent`; the model sees the compact text rendering. */
export interface ToolOutputs {
  readonly habitat_search: Envelope;
  readonly habitat_facts: Envelope;
  readonly habitat_passage: Envelope;
  readonly habitat_history: Envelope;
  readonly habitat_status: StatusAnswer;
}

/** The name of a Habitat tool. */
export type ToolName = keyof ToolOutputs;

/** A read-only tool: its name, a fixed description and the schema that validates its input. */
export interface ToolDefinition<
  Name extends ToolName = ToolName,
  Input extends z.ZodType = z.ZodType,
> {
  readonly name: Name;
  readonly description: string;
  readonly inputSchema: Input;
}

/** The five tools, in the order `tools/list` serves them. Descriptions are fixed text. */
export const TOOLS = [
  {
    name: 'habitat_search',
    description:
      'Search SEC company facts and eCFR regulations. A CFR citation returns that section; a ' +
      'company, metric and period ("AAPL revenue FY2023") returns that fact; other text returns ' +
      'ranked regulation passages and XBRL concepts. Answers fit max_tokens (estimated).',
    inputSchema: searchInput,
  },
  {
    name: 'habitat_facts',
    description:
      'Reported values for every combination of entities (ticker, CIK or name), metrics (a plain ' +
      'name such as revenue, or a taxonomy:Tag concept) and periods (FY2023, Q2 2024, 2023-09-30), ' +
      'at most 200 cells. known reads as of a date (YYYY-MM-DD), latest or as_reported.',
    inputSchema: factsInput,
  },
  {
    name: 'habitat_passage',
    description:
      'The text of one eCFR section by citation (12 CFR 1026.43) or id, as in force on valid ' +
      '(default: the current date of the source) and as published by known.',
    inputSchema: passageInput,
  },
  {
    name: 'habitat_history',
    description:
      'Every filed value of one company, metric and period, with how each changed the reported ' +
      'value; or every version of one eCFR section. Pages of up to 200 rows; pass cursor to continue.',
    inputSchema: historyInput,
  },
  {
    name: 'habitat_status',
    description:
      'The snapshot served, coverage per company and regulation part, and whether dense search ' +
      'is available.',
    inputSchema: statusInput,
  },
] as const satisfies readonly ToolDefinition[];

/** The kinds of answer an agent can submit. */
export const ANSWER_KINDS = ['number', 'date', 'text', 'not_found'] as const;

/** The kind of a submitted or expected answer. */
export type AnswerKind = (typeof ANSWER_KINDS)[number];

/**
 * Input of `submit_answer`, the call that ends every benchmark task in every arm. `value` is the
 * answer as written (a number may carry separators, a currency sign or a scale word; a date is
 * `YYYY-MM-DD` or `Month D, YYYY`); for `not_found` it is the reason and may be empty. Scoring
 * reads this call and nothing else.
 */
export const submitAnswerInput = z.strictObject({
  kind: z.enum(ANSWER_KINDS),
  value: z.string().max(MAX_QUERY_CHARS),
  unit: z.string().min(1).max(64).optional(),
  citations: z.array(text).max(MAX_CITATIONS),
});

/** A validated `submit_answer` call. */
export type SubmitAnswer = z.output<typeof submitAnswerInput>;

/** The `submit_answer` tool, identical in every arm. */
export const SUBMIT_ANSWER = {
  name: 'submit_answer',
  description:
    'Submit your final answer. Call it exactly once. kind is number, date, text or not_found; ' +
    'not_found is a valid answer when the question cannot be answered. citations lists the ' +
    'sources you relied on (an SEC accession number, a URL or a CFR citation).',
  inputSchema: submitAnswerInput,
} as const;
