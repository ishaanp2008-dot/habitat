import type { HabitatError } from './errors.ts';
import type { Envelope, StatusAnswer } from './envelope.ts';
import type { FactsInput, HistoryInput, PassageInput, SearchInput } from './tools.ts';
import type { Result } from '../core/result.ts';

/**
 * The one answer surface behind every transport. The HTTP routes and the MCP tools validate their
 * input with the schemas in `tools.ts`, call exactly one method here and serialize what comes back,
 * so the two transports cannot drift apart.
 *
 * Every method reads one snapshot and no clock: the same input against the same snapshot returns
 * the same envelope. A question the index cannot answer is an `ok` envelope whose `notFound` says
 * why; `err` is for input the service cannot interpret and for store failures.
 */
export interface AnswerService {
  /** Entities by metrics by periods, read as of one knowledge date. */
  facts(input: FactsInput): Result<Envelope, HabitatError>;
  /** Free text over facts and passages. Asynchronous because a query may need embedding. */
  search(input: SearchInput): Promise<Result<Envelope, HabitatError>>;
  /** The text of one citation as in force on a date. */
  passage(input: PassageInput): Result<Envelope, HabitatError>;
  /** Every assertion of a fact, or every version of a section, one page at a time. */
  history(input: HistoryInput): Result<Envelope, HabitatError>;
  /** Sources, coverage and the snapshot being served. */
  status(): Result<StatusAnswer, HabitatError>;
}
