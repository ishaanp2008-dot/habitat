import { parseDecimal, type Decimal, type DecimalError } from './decimal.ts';
import { err, ok, type Result } from './result.ts';

/**
 * A JSON number exactly as it was written in the source text, before any conversion to a double.
 * `source` is always a valid JSON number token, so `toDecimal` fails only when the value exceeds
 * the decimal digit limit.
 */
export class ExactNumber {
  /** The number token from the source text, unchanged: `1.0e-4` stays `1.0e-4`. */
  readonly source: string;

  /** Wraps a JSON number token. Only `parseJsonExact` constructs these from untrusted text. */
  constructor(source: string) {
    this.source = source;
  }

  /** The exact canonical decimal of the token. No value passes through a float. */
  toDecimal(): Result<Decimal, DecimalError> {
    return parseDecimal(this.source);
  }
}

/** A parsed JSON value whose numbers are `ExactNumber`s. Objects are plain, with own keys only. */
export type JsonExact =
  | null
  | boolean
  | string
  | ExactNumber
  | readonly JsonExact[]
  | { readonly [key: string]: JsonExact };

/** Text that is not valid JSON, with the parser's message. */
export interface JsonExactError {
  readonly code: 'json_malformed';
  readonly message: string;
}

interface ReviverContext {
  readonly source?: string;
}

function revive(this: unknown, _key: string, value: unknown, context?: ReviverContext): unknown {
  if (typeof value !== 'number') {
    return value;
  }
  if (context?.source === undefined) {
    // Node 24 and later always pass the source text for primitives; anything else is unsupported.
    throw new Error(
      'JSON.parse does not provide source text on this runtime; Node 24+ is required.',
    );
  }
  return new ExactNumber(context.source);
}

/**
 * Parses JSON text as `JSON.parse` does, except that every number is delivered as an
 * `ExactNumber` carrying its exact source token, so `9007199254740993` and
 * `0.1000000000000000055511151231257827` keep every digit. Invalid JSON is returned as
 * `json_malformed`. Duplicate keys keep the last value, as in `JSON.parse`.
 */
export function parseJsonExact(text: string): Result<JsonExact, JsonExactError> {
  try {
    return ok(JSON.parse(text, revive) as JsonExact);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return err({ code: 'json_malformed', message: error.message });
    }
    throw error;
  }
}
