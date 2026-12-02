import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  browseArm,
  CLOSED_ARM,
  FakeToolProvider,
  habitatArm,
  type ArmDefinition,
} from '../agent/arms.ts';
import { BudgetGuard, loadPriceBook, pricesFor, type TieredModelPrices } from '../agent/cost.ts';
import { runTrial } from '../agent/loop.ts';
import { ScriptedModel } from '../agent/scripted.ts';
import { MemoryTranscript } from '../agent/transcript.ts';
import { PROTOCOL_LIMITS, PROTOCOL_MAX_TOKENS } from './bench-run.ts';
import {
  capRefusal,
  firstRequestReservations,
  renderReservations,
  type FirstRequestReservation,
} from './run-cli.ts';

const book = loadPriceBook(fileURLToPath(new URL('../../bench/prices.json', import.meta.url)));

function sonnet(): { prices: TieredModelPrices; fee: number } {
  if (!book.ok) {
    throw new Error(book.error.message);
  }
  const prices = pricesFor(book.value, 'claude-sonnet-5-5');
  if (!prices.ok) {
    throw new Error(prices.error.message);
  }
  return { prices: prices.value, fee: book.value.webSearchPerThousandMicroUsd };
}

const habitat = habitatArm(
  new FakeToolProvider([
    {
      name: 'habitat_search',
      description: 'Searches the index.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      handler: () => ({ isError: false, text: 'nothing' }),
    },
  ]),
);
const browse = browseArm({ maxContentTokens: 50000, searchResultTokens: 20000 });
const short = 'What was the revenue?';
const long = `${short} ${'Give it in millions of US dollars for the fiscal year. '.repeat(20)}`;

// A trial with a real guard of `cap`: how many requests reached the model, and how it ended.
async function trialUnder(arm: ArmDefinition, question: string, cap: number) {
  const { prices, fee } = sonnet();
  const model = new ScriptedModel([]);
  const result = await runTrial({
    task: 't',
    question,
    trial: 1,
    arm,
    model,
    limits: PROTOCOL_LIMITS,
    maxTokensPerRequest: PROTOCOL_MAX_TOKENS,
    prices,
    webSearchPerThousandMicroUsd: fee,
    budget: new BudgetGuard(cap),
    clock: { nowMs: () => 0 },
    transcript: new MemoryTranscript(),
  });
  return { requests: model.requests.length, end: result.end.kind === 'error' && result.end.code };
}

describe('first-request reservations', () => {
  it('are exactly what the real guard needs to start the first request of the longest question', async () => {
    const { prices, fee } = sonnet();
    const arms = [habitat, browse, CLOSED_ARM];
    const found = await firstRequestReservations(arms, [short, long], prices, fee);
    expect(found.map((r) => r.arm)).toEqual(['habitat', 'browse', 'closed']);
    for (const [index, arm] of arms.entries()) {
      const microUsd = found[index]?.microUsd ?? 0;
      expect(await trialUnder(arm, long, microUsd)).toMatchObject({ requests: 1 });
      expect(await trialUnder(arm, long, microUsd - 1)).toEqual({
        requests: 0,
        end: 'E_BUDGET_CAP',
      });
    }
  });

  it('grow with the browse bounds and are largest for the browse arm', async () => {
    const { prices, fee } = sonnet();
    const at = async (fetch: 20000 | 50000, search: number) =>
      (
        await firstRequestReservations(
          [browseArm({ maxContentTokens: fetch, searchResultTokens: search })],
          [short],
          prices,
          fee,
        )
      )[0]?.microUsd ?? 0;
    expect(await at(20000, 20000)).toBeLessThan(await at(50000, 20000));
    expect(await at(50000, 20000)).toBeLessThan(await at(50000, 50000));
    const all = await firstRequestReservations([habitat, browse, CLOSED_ARM], [short], prices, fee);
    const [h, b, c] = all.map((r) => r.microUsd);
    expect(b).toBeGreaterThan(h ?? 0);
    expect(h).toBeGreaterThan(c ?? 0);
  });

  it('call no model and are zero with no questions', async () => {
    const { prices, fee } = sonnet();
    expect(await firstRequestReservations([CLOSED_ARM], [], prices, fee)).toEqual([
      { arm: 'closed', microUsd: 0 },
    ]);
  });
});

describe('the cap check', () => {
  const reservations: FirstRequestReservation[] = [
    { arm: 'habitat', microUsd: 180_400 },
    { arm: 'browse', microUsd: 4_069_640 },
    { arm: 'closed', microUsd: 168_392 },
  ];

  it('passes a cap of exactly the largest reservation and refuses one micro-dollar less', () => {
    expect(capRefusal(reservations, 4_069_640)).toBeNull();
    expect(capRefusal(reservations, 25_000_000)).toBeNull();
    expect(capRefusal(reservations, 4_069_639)).toBe(
      "--budget 4.069639 cannot start the browse arm: the budget guard holds up to $4.06964 before a trial's first request there; the smallest cap that lets every arm start is --budget 4.06964, and a smaller --fetch-tokens or --search-result-tokens lowers it",
    );
    expect(capRefusal([], 1)).toBeNull();
  });

  it('names the browse flags only when the browse arm sets the cap', () => {
    expect(capRefusal(reservations.slice(0, 1), 3_000_000)).toBeNull();
    expect(
      capRefusal(
        [reservations[0], reservations[2]].flatMap((r) => r ?? []),
        100_000,
      ),
    ).toBe(
      "--budget 0.10 cannot start the habitat arm: the budget guard holds up to $0.1804 before a trial's first request there; the smallest cap that lets every arm start is --budget 0.1804",
    );
  });

  it('prints every arm and the smallest cap, exact to the micro-dollar', () => {
    expect(renderReservations(reservations)).toBe(
      "First-request reservation, the most the budget guard holds before a trial's first request (the largest over the tasks): habitat $0.1804, browse $4.06964, closed $0.168392.\n" +
        'A live run needs --budget 4.06964 or more; a smaller cap is refused before any trial starts.\n',
    );
  });
});
