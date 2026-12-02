import fc from 'fast-check';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { UsageTotals } from '../contracts/bench.ts';
import { NO_SERVER_TOOLS } from './arms.ts';
import {
  BudgetGuard,
  loadPriceBook,
  parsePriceBook,
  picoToMicroUsd,
  pricesFor,
  RefusingGuard,
  responseCostPico,
  worstCaseMicroUsd,
  type PriceBook,
  type TieredModelPrices,
} from './cost.ts';
import { ZERO_USAGE } from './model.ts';

const bookResult = loadPriceBook(
  fileURLToPath(new URL('../../bench/prices.json', import.meta.url)),
);

function book(): PriceBook {
  if (!bookResult.ok) {
    throw new Error(bookResult.error.message);
  }
  return bookResult.value;
}

function model(name: string): TieredModelPrices {
  const found = pricesFor(book(), name);
  if (!found.ok) {
    throw new Error(found.error.message);
  }
  return found.value;
}

const searchFee = 10_000_000;

describe('bench/prices.json', () => {
  it('parses, with its date, source and the three priced models', () => {
    expect(book().asOf).toBe('2026-12-01');
    expect(book().source).toMatch(/^https:\/\//);
    expect(book().models.map((entry) => entry.model)).toEqual([
      'claude-haiku-5-5',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    expect(book().webSearchPerThousandMicroUsd).toBe(searchFee);
  });

  it('holds the published per-million prices in micro-dollars', () => {
    expect(model('claude-sonnet-5-5')).toMatchObject({
      input: 2_000_000,
      cacheWrite5m: 2_500_000,
      cacheWrite1h: 4_000_000,
      cacheRead: 100_000,
      output: 10_000_000,
    });
    expect(model('claude-haiku-5-5').longContext?.aboveInputTokens).toBe(100_000);
  });

  it('rejects a malformed book, an impossible date and a duplicated model', () => {
    expect(parsePriceBook('{').ok).toBe(false);
    const valid = JSON.stringify({ ...book(), asOf: '2026-02-30' });
    expect(parsePriceBook(valid).ok).toBe(false);
    const twice = { ...book(), models: [...book().models, book().models[0]] };
    expect(parsePriceBook(JSON.stringify(twice)).ok).toBe(false);
    expect(pricesFor(book(), 'no-such-model').ok).toBe(false);
  });
});

const usage = (fields: Partial<UsageTotals>): UsageTotals => ({ ...ZERO_USAGE, ...fields });

describe('cost', () => {
  it('prices every usage field exactly, in picodollars', () => {
    const sonnet = model('claude-sonnet-5-5');
    // 1000 * 2 + 200 * 2.5 + 100 * 4 + 5000 * 0.1 + 300 * 10 dollars per million, plus 2 searches
    // at $0.01: 6.4e-3 + 2e-2 dollars.
    const pico = responseCostPico(
      usage({
        inputTokens: 1000,
        cacheWrite5mTokens: 200,
        cacheWrite1hTokens: 100,
        cacheReadTokens: 5000,
        outputTokens: 300,
        webSearchRequests: 2,
        webFetchRequests: 7,
      }),
      sonnet,
      searchFee,
    );
    expect(pico).toBe(6_400_000_000n + 20_000_000_000n);
    expect(picoToMicroUsd(pico)).toBe(26_400);
  });

  it('rounds a fraction of a micro-dollar up, never down', () => {
    expect(picoToMicroUsd(0n)).toBe(0);
    expect(picoToMicroUsd(1n)).toBe(1);
    expect(picoToMicroUsd(1_000_000n)).toBe(1);
    expect(picoToMicroUsd(1_000_001n)).toBe(2);
  });

  it('applies the long-context tier to the whole request once the prompt passes it', () => {
    const haiku = model('claude-haiku-5-5');
    const at = responseCostPico(
      usage({ inputTokens: 100_000, outputTokens: 10 }),
      haiku,
      searchFee,
    );
    const over = responseCostPico(
      usage({ inputTokens: 90_000, cacheReadTokens: 10_001, outputTokens: 10 }),
      haiku,
      searchFee,
    );
    expect(at).toBe(100_000n * 100_000n + 10n * 500_000n);
    expect(over).toBe(90_000n * 500_000n + 10_001n * 50_000n + 10n * 2_500_000n);
  });

  it('never reserves less than a response within the bounds costs', () => {
    const sonnet = model('claude-sonnet-5-5');
    const haiku = model('claude-haiku-5-5');
    fc.assert(
      fc.property(
        fc.constantFrom(sonnet, haiku),
        fc.nat(300_000),
        fc.nat(50_000),
        fc.nat(10),
        fc.nat(15),
        (prices, prompt, maxOutput, searches, fetches) => {
          const bounds = {
            searchUses: 10,
            searchResultTokens: 5000,
            fetchUses: 15,
            fetchContentTokens: 20000,
          };
          const reserve = worstCaseMicroUsd(
            { promptTokens: prompt, maxOutputTokens: maxOutput, bounds },
            prices,
            searchFee,
          );
          // Any split of the bounded input between uncached input, writes and reads.
          const input = prompt + searches * 5000 + fetches * 20000;
          for (const split of [
            usage({ inputTokens: input }),
            usage({ cacheWrite1hTokens: input }),
            usage({ cacheReadTokens: input }),
          ]) {
            const actual = responseCostPico(
              { ...split, outputTokens: maxOutput, webSearchRequests: searches },
              prices,
              searchFee,
            );
            expect(picoToMicroUsd(actual)).toBeLessThanOrEqual(reserve);
          }
        },
      ),
    );
  });

  it('reserves nothing for server tools in an arm that has none', () => {
    const sonnet = model('claude-sonnet-5-5');
    const reserve = worstCaseMicroUsd(
      { promptTokens: 1000, maxOutputTokens: 100, bounds: NO_SERVER_TOOLS },
      sonnet,
      searchFee,
    );
    // 1000 tokens at the 1h write rate ($4) plus 100 at $10: 4000 + 1000 micro-dollars.
    expect(reserve).toBe(5000);
  });
});

describe('the budget guard', () => {
  it('refuses a reservation that could cross the cap and starts one that fits exactly', () => {
    const guard = new BudgetGuard(1000);
    const first = guard.reserve(600);
    expect(first.ok).toBe(true);
    const refused = guard.reserve(401);
    expect(refused.ok ? null : refused.error.code).toBe('E_BUDGET_CAP');
    expect(guard.reserve(400).ok).toBe(true);
    expect(guard.reservedMicroUsd).toBe(1000);
  });

  it('frees the unused part of a reservation when it settles, and counts overruns in full', () => {
    const guard = new BudgetGuard(1000);
    const held = guard.reserve(900);
    if (!held.ok) throw new Error('reservation refused');
    guard.settle(held.value, 100);
    expect(guard.spentMicroUsd).toBe(100);
    expect(guard.reservedMicroUsd).toBe(0);
    const next = guard.reserve(900);
    if (!next.ok) throw new Error('reservation refused');
    guard.settle(next.value, 950);
    expect(guard.spentMicroUsd).toBe(1050);
    expect(guard.reserve(0).ok).toBe(false);
  });

  it('counts money spent before a resume', () => {
    const guard = new BudgetGuard(1000, 700);
    expect(guard.reserve(301).ok).toBe(false);
    expect(guard.reserve(300).ok).toBe(true);
  });

  it('keeps spent plus reserved within the cap over any sequence of reservations', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(500), fc.nat(500), fc.boolean())), (steps) => {
        const guard = new BudgetGuard(2000);
        for (const [ask, cost, settle] of steps) {
          const held = guard.reserve(ask);
          if (held.ok && settle) {
            guard.settle(held.value, Math.min(ask, cost));
          }
          expect(guard.spentMicroUsd + guard.reservedMicroUsd).toBeLessThanOrEqual(2000);
        }
      }),
    );
  });

  it('treats settling twice and bad amounts as programmer errors', () => {
    const guard = new BudgetGuard(10);
    const held = guard.reserve(5);
    if (!held.ok) throw new Error('reservation refused');
    guard.settle(held.value, 1);
    expect(() => {
      guard.settle(held.value, 1);
    }).toThrow();
    expect(() => guard.reserve(1.5)).toThrow(RangeError);
    expect(() => new BudgetGuard(-1)).toThrow(RangeError);
  });
});

describe('the refusing guard', () => {
  it('refuses every reservation, zero included, and keeps the largest amount asked', () => {
    const guard = new RefusingGuard();
    expect(guard.largestAskedMicroUsd).toBe(0);
    for (const ask of [300, 0, 1200, 700]) {
      const refused = guard.reserve(ask);
      expect(refused.ok ? null : refused.error.code).toBe('E_BUDGET_CAP');
    }
    expect(guard.largestAskedMicroUsd).toBe(1200);
    expect(guard.reservedMicroUsd).toBe(0);
    expect(guard.spentMicroUsd).toBe(0);
    expect(() => guard.reserve(-1)).toThrow(RangeError);
  });
});

describe('reading prices', () => {
  it('names what is wrong with a book of the wrong shape, and a file that cannot be read', () => {
    const missing = parsePriceBook('{}');
    expect(missing.ok ? null : missing.error.code).toBe('E_BAD_INPUT');
    const unread = loadPriceBook('no/such/prices.json');
    expect(unread.ok ? null : unread.error.message).toBe(
      'no/such/prices.json: cannot read the file; pass --prices a price file.',
    );
    const named = parsePriceBook('{', 'mine.json');
    expect(named.ok ? null : named.error.message).toBe(
      'mine.json: not valid JSON; fix the file or pass --prices another one.',
    );
  });

  it('names the models the book prices when asked for one it does not', () => {
    const missing = pricesFor(book(), 'no-such-model');
    const known = book()
      .models.map((entry) => entry.model)
      .join(', ');
    expect(missing.ok ? null : missing.error).toEqual({
      code: 'E_BAD_INPUT',
      message: `the price table has no prices for model no-such-model; pass --model one of ${known}.`,
    });
  });
});
