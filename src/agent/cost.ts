import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ModelPrices, PriceTable, UsageTotals } from '../contracts/bench.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { parseIsoDate } from '../core/date.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { ServerToolBounds } from './arms.ts';
import { promptTokens } from './model.ts';

/**
 * Prices that replace a model's standard prices for a whole request once that request's prompt
 * (uncached input, cache writes and cache reads) exceeds `aboveInputTokens`.
 */
export interface LongContextPrices {
  readonly aboveInputTokens: number;
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

/** A model's prices, with the long-context tier when the model has one. */
export interface TieredModelPrices extends ModelPrices {
  readonly longContext?: LongContextPrices;
}

/** `bench/prices.json` as read: a `PriceTable` whose models may carry a long-context tier. */
export interface PriceBook extends PriceTable {
  readonly models: readonly TieredModelPrices[];
}

const microUsd = z.int().min(0).max(1_000_000_000);
const rates = {
  input: microUsd,
  cacheWrite5m: microUsd,
  cacheWrite1h: microUsd,
  cacheRead: microUsd,
  output: microUsd,
};

const priceBookSchema = z.strictObject({
  asOf: z.string(),
  source: z.url(),
  models: z
    .array(
      z.strictObject({
        model: z.string().min(1),
        ...rates,
        longContext: z.strictObject({ aboveInputTokens: z.int().min(1), ...rates }).optional(),
      }),
    )
    .min(1),
  webSearchPerThousandMicroUsd: microUsd,
});

function badPrices(source: string, message: string): HabitatError {
  return { code: ErrorCode.E_BAD_INPUT, message: `${source}: ${message}` };
}

/**
 * Parses the text of a price file such as `bench/prices.json`; `source` names it in messages.
 * Fails with `E_BAD_INPUT` on malformed JSON, a field of the wrong shape, a date that does not
 * exist, or a model listed twice.
 */
export function parsePriceBook(
  text: string,
  source = 'bench/prices.json',
): Result<PriceBook, HabitatError> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err(badPrices(source, 'not valid JSON; fix the file or pass --prices another one.'));
  }
  const parsed = priceBookSchema.safeParse(json);
  if (!parsed.success) {
    return err(badPrices(source, parsed.error.issues.map((issue) => issue.message).join('; ')));
  }
  const asOf = parseIsoDate(parsed.data.asOf);
  if (!asOf.ok) {
    return err(badPrices(source, `asOf is not a calendar date: ${parsed.data.asOf}`));
  }
  const names = parsed.data.models.map((entry) => entry.model);
  if (new Set(names).size !== names.length) {
    return err(badPrices(source, 'a model is listed twice'));
  }
  const models: TieredModelPrices[] = parsed.data.models.map(({ longContext, ...base }) =>
    longContext === undefined ? base : { ...base, longContext },
  );
  return ok({
    asOf: asOf.value,
    source: parsed.data.source,
    models,
    webSearchPerThousandMicroUsd: parsed.data.webSearchPerThousandMicroUsd,
  });
}

/** Reads and parses a price file. A file that cannot be read fails with `E_BAD_INPUT`. */
export function loadPriceBook(path: string): Result<PriceBook, HabitatError> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return err(badPrices(path, 'cannot read the file; pass --prices a price file.'));
  }
  return parsePriceBook(text, path);
}

/**
 * The prices of `model`. Fails with `E_BAD_INPUT`, naming the models the book does price, when it
 * has no entry for `model`.
 */
export function pricesFor(book: PriceBook, model: string): Result<TieredModelPrices, HabitatError> {
  const found = book.models.find((entry) => entry.model === model);
  if (found !== undefined) {
    return ok(found);
  }
  const known = book.models.map((entry) => entry.model).join(', ');
  return err({
    code: ErrorCode.E_BAD_INPUT,
    message: `the price table has no prices for model ${model}; pass --model one of ${known}.`,
  });
}

type Rates = Omit<LongContextPrices, 'aboveInputTokens'>;

function ratesFor(prices: TieredModelPrices, prompt: number): Rates {
  const tier = prices.longContext;
  return tier !== undefined && prompt > tier.aboveInputTokens ? tier : prices;
}

const picoPerMicro = 1_000_000n;

/**
 * The exact billed cost of one response, in picodollars (10^-12 USD): every token count times its
 * rate in micro-dollars per million tokens, plus the web search fee. The long-context tier applies
 * to the whole request when its prompt exceeds the tier's threshold.
 */
export function responseCostPico(
  usage: UsageTotals,
  prices: TieredModelPrices,
  webSearchPerThousandMicroUsd: number,
): bigint {
  const r = ratesFor(prices, promptTokens(usage));
  const tokens =
    BigInt(usage.inputTokens) * BigInt(r.input) +
    BigInt(usage.cacheWrite5mTokens) * BigInt(r.cacheWrite5m) +
    BigInt(usage.cacheWrite1hTokens) * BigInt(r.cacheWrite1h) +
    BigInt(usage.cacheReadTokens) * BigInt(r.cacheRead) +
    BigInt(usage.outputTokens) * BigInt(r.output);
  // A fee per 1,000 searches in micro-dollars is fee * 10^6 / 10^3 picodollars per search.
  const searches = BigInt(usage.webSearchRequests) * BigInt(webSearchPerThousandMicroUsd) * 1000n;
  return tokens + searches;
}

/** Picodollars rounded up to whole micro-dollars, so a cost is never understated. */
export function picoToMicroUsd(pico: bigint): number {
  const micro = (pico + picoPerMicro - 1n) / picoPerMicro;
  return Number(micro);
}

/** What the next request could cost at most, before server tools: its prompt and its output cap. */
export interface WorstCaseRequest {
  readonly promptTokens: number;
  readonly maxOutputTokens: number;
  readonly bounds: ServerToolBounds;
}

/**
 * An upper bound on the cost of one request, in micro-dollars, rounded up: the prompt plus every
 * server tool use the request may make at its largest result, all priced at the dearest input-side
 * rate of the tier that total reaches; the output cap at the output rate; and every allowed search
 * at the search fee.
 */
export function worstCaseMicroUsd(
  request: WorstCaseRequest,
  prices: TieredModelPrices,
  webSearchPerThousandMicroUsd: number,
): number {
  const { bounds } = request;
  const input =
    request.promptTokens +
    bounds.searchUses * bounds.searchResultTokens +
    bounds.fetchUses * bounds.fetchContentTokens;
  const r = ratesFor(prices, input);
  const inputRate = Math.max(r.input, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead);
  const pico =
    BigInt(input) * BigInt(inputRate) +
    BigInt(request.maxOutputTokens) * BigInt(r.output) +
    BigInt(bounds.searchUses) * BigInt(webSearchPerThousandMicroUsd) * 1000n;
  return picoToMicroUsd(pico);
}

/** Money held for one request until its real cost is known. */
export interface Reservation {
  readonly id: number;
  readonly microUsd: number;
}

/**
 * The spending cap of a run. Before each request the caller reserves that request's worst case;
 * a reservation that could take spent plus reserved money past the cap is refused, so no request
 * that could cross the cap is started. Settling replaces the reservation with the real cost. Safe
 * to share between concurrent trials: every check and update is synchronous.
 */
export class BudgetGuard {
  readonly capMicroUsd: number;
  #spent = 0;
  #reserved = 0;
  #nextId = 1;
  readonly #open = new Map<number, number>();

  /**
   * A guard for `capMicroUsd` that counts `alreadySpentMicroUsd` (money spent by an earlier,
   * resumed part of the run) as spent. Throws a RangeError unless both are non-negative safe
   * integers.
   */
  constructor(capMicroUsd: number, alreadySpentMicroUsd = 0) {
    for (const value of [capMicroUsd, alreadySpentMicroUsd]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`amounts must be non-negative integers: ${String(value)}`);
      }
    }
    this.capMicroUsd = capMicroUsd;
    this.#spent = alreadySpentMicroUsd;
  }

  /** Money spent by settled requests. */
  get spentMicroUsd(): number {
    return this.#spent;
  }

  /** Money held by open reservations. */
  get reservedMicroUsd(): number {
    return this.#reserved;
  }

  /**
   * Holds `microUsd` for a request, or refuses with `E_BUDGET_CAP` when spent, reserved and this
   * amount together exceed the cap. Throws a RangeError for an amount that is not a non-negative
   * safe integer.
   */
  reserve(microUsd: number): Result<Reservation, HabitatError> {
    if (!Number.isSafeInteger(microUsd) || microUsd < 0) {
      throw new RangeError(`reservation must be a non-negative integer: ${String(microUsd)}`);
    }
    if (this.#spent + this.#reserved + microUsd > this.capMicroUsd) {
      return err({
        code: ErrorCode.E_BUDGET_CAP,
        message:
          `a request that could cost ${String(microUsd)} micro-USD was not started: ` +
          `spent ${String(this.#spent)}, reserved ${String(this.#reserved)}, ` +
          `cap ${String(this.capMicroUsd)}`,
      });
    }
    const id = this.#nextId++;
    this.#open.set(id, microUsd);
    this.#reserved += microUsd;
    return ok({ id, microUsd });
  }

  /**
   * Closes a reservation and records what the request really cost, even when that exceeds the
   * amount reserved. Throws if the reservation is not open: settling twice is a programmer error.
   */
  settle(reservation: Reservation, actualMicroUsd: number): void {
    const held = this.#open.get(reservation.id);
    if (held === undefined) {
      throw new Error(`reservation ${String(reservation.id)} is not open`);
    }
    this.#open.delete(reservation.id);
    this.#reserved -= held;
    this.#spent += actualMicroUsd;
  }
}

/**
 * A guard that starts no request: it refuses every reservation with `E_BUDGET_CAP` and keeps the
 * largest amount it was asked to hold. A trial run against it stops before its first request, and
 * `largestAskedMicroUsd` is what a guard with room would have held for that request, computed by
 * the trial loop itself.
 */
export class RefusingGuard extends BudgetGuard {
  #largest = 0;

  constructor() {
    super(0);
  }

  /** The largest reservation asked for so far; zero before the first. */
  get largestAskedMicroUsd(): number {
    return this.#largest;
  }

  /**
   * Records `microUsd` and refuses it. Throws a RangeError for an amount that is not a
   * non-negative safe integer, as every guard does.
   */
  override reserve(microUsd: number): Result<Reservation, HabitatError> {
    if (!Number.isSafeInteger(microUsd) || microUsd < 0) {
      throw new RangeError(`reservation must be a non-negative integer: ${String(microUsd)}`);
    }
    this.#largest = Math.max(this.#largest, microUsd);
    return err({
      code: ErrorCode.E_BUDGET_CAP,
      message: `a request that could cost ${String(microUsd)} micro-USD was not started: this guard starts none`,
    });
  }
}
