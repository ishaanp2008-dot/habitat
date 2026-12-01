import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskLimits, UsageTotals } from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import { estimateTokens } from '../core/tokens.ts';
import { createAnthropicModel } from './anthropic.ts';
import {
  browseArm,
  FakeToolProvider,
  habitatArm,
  NO_SERVER_TOOLS,
  SUBMIT_ANSWER_TOOL,
  SYSTEM_PROMPT,
  type ArmDefinition,
} from './arms.ts';
import {
  BudgetGuard,
  picoToMicroUsd,
  responseCostPico,
  worstCaseMicroUsd,
  type TieredModelPrices,
} from './cost.ts';
import {
  fakeFetch,
  messageStream,
  streamResponse,
  type CapturedRequest,
} from './fake-transport.ts';
import { REMINDER, runTrial, type LoopResult } from './loop.ts';
import { ZERO_USAGE, type ModelClient } from './model.ts';
import { ScriptedModel, scriptedSubmit, scriptedTurn, type ScriptStep } from './scripted.ts';
import { MemoryTranscript, serializeTranscript } from './transcript.ts';

const prices: TieredModelPrices = {
  model: 'scripted',
  input: 2_000_000,
  cacheWrite5m: 2_500_000,
  cacheWrite1h: 4_000_000,
  cacheRead: 100_000,
  output: 10_000_000,
};
const searchFee = 10_000_000;
const maxTokens = 16000;
const limits: TaskLimits = { requests: 30, wallMs: 600_000, inputTokens: 2_000_000 };
const question = 'What was revenue?';
const answer: SubmitAnswer = { kind: 'number', value: '42', citations: ['0000000001-23-000001'] };
const factText = 'revenue FY2023: 42';

/** A clock that moves only when a test moves it. */
interface ManualClock {
  now: number;
  nowMs(): number;
}

function manualClock(): ManualClock {
  const clock = {
    now: 0,
    nowMs: (): number => clock.now,
  };
  return clock;
}

function facts(onCall: () => void = () => undefined): FakeToolProvider {
  return new FakeToolProvider([
    {
      name: 'habitat_facts',
      description: 'facts',
      inputSchema: { type: 'object' },
      handler: () => {
        onCall();
        return { isError: false, text: factText };
      },
    },
  ]);
}

/** The budget guard, recording every amount a request reserves. */
class RecordingGuard extends BudgetGuard {
  readonly amounts: number[] = [];

  override reserve(microUsd: number): ReturnType<BudgetGuard['reserve']> {
    this.amounts.push(microUsd);
    return super.reserve(microUsd);
  }
}

interface Options {
  readonly arm?: ArmDefinition;
  readonly budget?: BudgetGuard;
  readonly clock?: ManualClock;
}

async function run(
  model: ModelClient,
  options: Options = {},
): Promise<{ result: LoopResult; transcript: MemoryTranscript }> {
  const transcript = new MemoryTranscript();
  const result = await runTrial({
    task: 'dev-lookup-001',
    question,
    trial: 1,
    arm: options.arm ?? habitatArm(facts()),
    model,
    limits,
    maxTokensPerRequest: maxTokens,
    prices,
    webSearchPerThousandMicroUsd: searchFee,
    budget: options.budget ?? new BudgetGuard(1_000_000_000),
    clock: options.clock ?? manualClock(),
    transcript,
  });
  return { result, transcript };
}

/** A scripted model whose every call takes `ms` on `clock`. */
function slowModel(steps: readonly ScriptStep[], clock: ManualClock, ms: number): ModelClient {
  const inner = new ScriptedModel(steps);
  return {
    model: inner.model,
    turn: (request) => {
      clock.now += ms;
      return inner.turn(request);
    },
  };
}

describe('the wall-clock limit', () => {
  it('ends a trial whose answer arrives after the limit as limit_wall', async () => {
    const clock = manualClock();
    const model = slowModel([scriptedSubmit('a', answer)], clock, 900_000);
    const { result, transcript } = await run(model, { clock });
    expect(result.end).toEqual({ kind: 'limit', code: 'limit_wall' });
    expect(result.requests).toBe(1);
    expect(result.timing.totalMs).toBe(900_000);
    expect(transcript.events.some((event) => event.kind === 'submit')).toBe(false);
  });

  it('ends a trial when a tool call crosses the limit, even before a submit in the same turn', async () => {
    const clock = manualClock();
    const model = new ScriptedModel([
      scriptedTurn(
        [
          { type: 'tool_use', id: 'a', name: 'habitat_facts', input: {} },
          { type: 'tool_use', id: 'b', name: 'submit_answer', input: answer },
        ],
        'tool_use',
      ),
    ]);
    const arm = habitatArm(
      facts(() => {
        clock.now += 700_000;
      }),
    );
    const { result, transcript } = await run(model, { clock, arm });
    expect(result.end).toEqual({ kind: 'limit', code: 'limit_wall' });
    expect(model.requests).toHaveLength(1);
    expect(transcript.events.at(-1)?.kind).toBe('tool_result');
  });
});

describe('tool calls in a turn that did not stop for them', () => {
  it('accepts a valid submit_answer whatever the stop reason', async () => {
    const model = new ScriptedModel([
      scriptedTurn(
        [
          { type: 'text', text: 'The answer follows.' },
          { type: 'tool_use', id: 's', name: 'submit_answer', input: answer },
        ],
        'end_turn',
      ),
    ]);
    const { result } = await run(model);
    expect(result.end).toEqual({ kind: 'submitted', answer });
    expect(model.requests).toHaveLength(1);
  });

  it('answers every other tool call and sends the reminder in the same message', async () => {
    const model = new ScriptedModel([
      scriptedTurn([{ type: 'tool_use', id: 'a', name: 'habitat_facts', input: {} }], 'end_turn'),
      scriptedSubmit('b', answer),
    ]);
    const { result, transcript } = await run(model);
    expect(result.end).toEqual({ kind: 'submitted', answer });
    expect(model.requests[1]?.lastMessage).toEqual({
      kind: 'tool_results',
      results: [{ toolUseId: 'a', isError: false, text: factText }],
      text: REMINDER,
    });
    expect(transcript.events.filter((event) => event.kind === 'reminder')).toHaveLength(1);
  });
});

describe('the reservation before each request', () => {
  it('covers the cost of the response that follows, from the last prompt, output and new text', async () => {
    const arm = habitatArm(facts());
    const tools = [...arm.tools, SUBMIT_ANSWER_TOOL];
    const added = [SYSTEM_PROMPT + question + JSON.stringify(tools), factText, factText];
    // Each prompt grows by the previous prompt and output plus the doubled estimate of the new
    // text plus the loop's allowance for the hidden tool prompt, all billed at the dearest
    // input-side rate, with output at the request cap: the tightest growth the rule must cover.
    const usages: UsageTotals[] = [];
    let previous = 0;
    for (const text of added) {
      const prompt = previous + 2 * estimateTokens(text) + 1000;
      usages.push({ ...ZERO_USAGE, cacheWrite1hTokens: prompt, outputTokens: maxTokens });
      previous = prompt + maxTokens;
    }
    const call = (id: string, usage: UsageTotals | undefined): ScriptStep =>
      scriptedTurn([{ type: 'tool_use', id, name: 'habitat_facts', input: {} }], 'tool_use', usage);
    const model = new ScriptedModel([
      call('a', usages[0]),
      call('b', usages[1]),
      scriptedTurn(
        [{ type: 'tool_use', id: 'c', name: 'submit_answer', input: answer }],
        'tool_use',
        usages[2],
      ),
    ]);
    const guard = new RecordingGuard(1_000_000_000);
    const { result } = await run(model, { arm, budget: guard });
    expect(result.end.kind).toBe('submitted');
    expect(guard.amounts).toHaveLength(3);
    usages.forEach((usage, i) => {
      const actual = picoToMicroUsd(responseCostPico(usage, prices, searchFee));
      expect(guard.amounts[i]).toBeGreaterThanOrEqual(actual);
      const before = usages[i - 1];
      const floor = worstCaseMicroUsd(
        {
          promptTokens:
            (before === undefined ? 0 : before.cacheWrite1hTokens + before.outputTokens) +
            estimateTokens(added[i] ?? ''),
          maxOutputTokens: maxTokens,
          bounds: NO_SERVER_TOOLS,
        },
        prices,
        searchFee,
      );
      expect(guard.amounts[i]).toBeGreaterThanOrEqual(floor);
    });
  });
});

// The SDK reads Date.now while it times a request; a Date whose clock stands at zero keeps the
// test off the real one. Responses come from a fake fetch, so nothing leaves the process.
class FixedDate extends Date {
  static override now(): number {
    return 0;
  }
}

describe('server tools in the browse arm', () => {
  beforeEach(() => {
    vi.stubGlobal('Date', FixedDate);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes the fetched URL and the fetch error code to the transcript', async () => {
    const url = 'https://www.sec.gov/Archives/edgar/data/1/000000000123000001/x.htm';
    const first = messageStream(
      [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_fetch', input: { url } },
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 'srvtoolu_1',
          caller: { type: 'direct' },
          content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' },
        },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
      ],
      'end_turn',
      { input_tokens: 10, output_tokens: 3, server_tool_use: { web_fetch_requests: 1 } },
    );
    const second = messageStream(
      [{ type: 'tool_use', id: 'toolu_2', name: 'submit_answer', input: answer }],
      'tool_use',
      { input_tokens: 20, output_tokens: 3 },
    );
    const captured: CapturedRequest[] = [];
    const built = createAnthropicModel(
      {
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        maxRetries: 0,
        timeoutMs: 1000,
        fetch: fakeFetch((n) => streamResponse(n === 1 ? first : second), captured),
        baseUrl: 'http://fake.invalid',
      },
      { ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000000' },
    );
    if (!built.ok) throw new Error(built.error.message);
    const arm = browseArm({ maxContentTokens: 20000, searchResultTokens: 1000 });
    const { result, transcript } = await run(built.value, { arm });

    expect(result.end).toEqual({ kind: 'submitted', answer });
    expect(result.toolCalls).toEqual([
      ['lookup', 1],
      ['submit_answer', 1],
      ['web_fetch', 1],
    ]);
    const lines = serializeTranscript(transcript.events)
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(
      expect.objectContaining({ kind: 'tool_call', name: 'web_fetch', input: { url } }),
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        kind: 'tool_result',
        name: 'web_fetch',
        isError: true,
        text: 'url_not_accessible',
      }),
    );
    // The unknown client call is answered before the reminder, in one user message.
    const messages = captured[1]?.body.messages as Record<string, unknown>[];
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          is_error: true,
          content: 'E_BAD_INPUT: the browse arm has no tool named lookup',
        },
        { type: 'text', text: REMINDER },
      ],
    });
  });
});
