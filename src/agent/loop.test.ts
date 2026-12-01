import { describe, expect, it } from 'vitest';
import type { TaskLimits } from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import {
  browseArm,
  CLOSED_ARM,
  FakeToolProvider,
  habitatArm,
  SYSTEM_PROMPT,
  type ArmDefinition,
} from './arms.ts';
import { BudgetGuard, type TieredModelPrices } from './cost.ts';
import { REMINDER, runTrial, type LoopResult } from './loop.ts';
import { ZERO_USAGE, type ModelClient, type MonotonicClock } from './model.ts';
import {
  ScriptedModel,
  scriptedFailure,
  scriptedSubmit,
  scriptedText,
  scriptedToolCall,
  scriptedTurn,
  type ScriptStep,
} from './scripted.ts';
import { MemoryTranscript } from './transcript.ts';

const prices: TieredModelPrices = {
  model: 'scripted',
  input: 2_000_000,
  cacheWrite5m: 2_500_000,
  cacheWrite1h: 4_000_000,
  cacheRead: 100_000,
  output: 10_000_000,
};

const limits: TaskLimits = { requests: 30, wallMs: 600_000, inputTokens: 2_000_000 };

const answer: SubmitAnswer = { kind: 'number', value: '42', citations: ['0000000001-23-000001'] };

/** A clock that advances `step` milliseconds on every reading. */
function steppingClock(step: number): MonotonicClock {
  let now = 0;
  return {
    nowMs: () => {
      now += step;
      return now;
    },
  };
}

function facts(): FakeToolProvider {
  return new FakeToolProvider([
    {
      name: 'habitat_facts',
      description: 'facts',
      inputSchema: { type: 'object' },
      handler: (input) =>
        typeof input === 'object' && input !== null && 'fail' in input
          ? { isError: true, text: 'E_BAD_INPUT: bad cell' }
          : { isError: false, text: 'revenue FY2023: 42' },
    },
    {
      name: 'habitat_status',
      description: 'status',
      inputSchema: { type: 'object' },
      handler: () => {
        throw new Error('server went away');
      },
    },
  ]);
}

interface Run {
  readonly result: LoopResult;
  readonly model: ScriptedModel;
  readonly transcript: MemoryTranscript;
  readonly budget: BudgetGuard;
}

async function run(
  steps: readonly ScriptStep[],
  options: {
    arm?: ArmDefinition;
    limits?: TaskLimits;
    budget?: BudgetGuard;
    clock?: MonotonicClock;
    model?: ModelClient;
  } = {},
): Promise<Run> {
  const model = new ScriptedModel(steps);
  const transcript = new MemoryTranscript();
  const budget = options.budget ?? new BudgetGuard(1_000_000_000);
  const result = await runTrial({
    task: 'dev-lookup-001',
    question: 'What was revenue?',
    trial: 1,
    arm: options.arm ?? habitatArm(facts()),
    model: options.model ?? model,
    limits: options.limits ?? limits,
    maxTokensPerRequest: 16000,
    prices,
    webSearchPerThousandMicroUsd: 10_000_000,
    budget,
    clock: options.clock ?? steppingClock(1),
    transcript,
  });
  return { result, model, transcript, budget };
}

describe('the agent loop', () => {
  it('ends at the first valid submit_answer and records it', async () => {
    const { result, model, transcript } = await run([
      scriptedToolCall('t1', 'habitat_facts', { entities: ['X'] }),
      scriptedSubmit('t2', answer),
    ]);
    expect(result.end).toEqual({ kind: 'submitted', answer });
    expect(result.requests).toBe(2);
    expect(result.toolCalls).toEqual([
      ['habitat_facts', 1],
      ['submit_answer', 1],
    ]);
    expect(model.requests[0]?.system).toBe(SYSTEM_PROMPT);
    expect(model.requests[0]?.toolNames).toEqual([
      'habitat_facts',
      'habitat_status',
      'submit_answer',
    ]);
    expect(model.requests[1]?.lastMessage).toEqual({
      kind: 'tool_results',
      results: [{ toolUseId: 't1', isError: false, text: 'revenue FY2023: 42' }],
    });
    expect(transcript.events.map((event) => event.kind)).toEqual([
      'start',
      'request',
      'response',
      'tool_call',
      'tool_result',
      'request',
      'response',
      'tool_call',
      'submit',
    ]);
  });

  it('sends exactly one fixed reminder after a turn without submit_answer', async () => {
    const { result, model, transcript } = await run([
      scriptedText('The answer is 42.'),
      scriptedSubmit('t1', answer),
    ]);
    expect(result.end.kind).toBe('submitted');
    expect(model.requests[1]?.lastMessage).toEqual({ kind: 'user_text', text: REMINDER });
    expect(transcript.events.filter((event) => event.kind === 'reminder')).toHaveLength(1);
  });

  it('records no_submission on the second turn without submit_answer', async () => {
    const { result, model } = await run([scriptedText('42'), scriptedText('still 42')]);
    expect(result.end).toEqual({ kind: 'no_submission' });
    expect(model.requests).toHaveLength(2);
  });

  it('counts a turn cut off by max_tokens without tool calls as a miss', async () => {
    const { result } = await run([
      scriptedText('partial', 'max_tokens'),
      scriptedText('partial again', 'max_tokens'),
    ]);
    expect(result.end).toEqual({ kind: 'no_submission' });
  });

  it('returns tool failures, thrown errors and unknown tools to the model as error results', async () => {
    const { result, model } = await run([
      scriptedTurn(
        [
          { type: 'tool_use', id: 'a', name: 'habitat_facts', input: { fail: true } },
          { type: 'tool_use', id: 'b', name: 'habitat_status', input: {} },
          { type: 'tool_use', id: 'c', name: 'web_search', input: {} },
        ],
        'tool_use',
      ),
      scriptedSubmit('d', answer),
    ]);
    expect(result.end.kind).toBe('submitted');
    const sent = model.requests[1]?.lastMessage;
    expect(sent?.kind).toBe('tool_results');
    if (sent?.kind !== 'tool_results') return;
    expect(sent.results.map((entry) => [entry.toolUseId, entry.isError])).toEqual([
      ['a', true],
      ['b', true],
      ['c', true],
    ]);
    expect(sent.results[1]?.text).toContain('server went away');
    expect(sent.results[2]?.text).toContain('no tool named web_search');
  });

  it('answers invalid submit_answer input with an error and keeps going', async () => {
    const { result, model } = await run([
      scriptedToolCall('x', 'submit_answer', { kind: 'number', value: 42 }),
      scriptedSubmit('y', answer),
    ]);
    expect(result.end).toEqual({ kind: 'submitted', answer });
    const sent = model.requests[1]?.lastMessage;
    expect(sent?.kind === 'tool_results' ? sent.results[0]?.isError : null).toBe(true);
  });

  it('gives the closed arm no tool but submit_answer', async () => {
    const { model, result } = await run(
      [scriptedToolCall('a', 'habitat_facts', {}), scriptedSubmit('b', answer)],
      { arm: CLOSED_ARM },
    );
    expect(model.requests[0]?.toolNames).toEqual(['submit_answer']);
    const sent = model.requests[1]?.lastMessage;
    expect(sent?.kind === 'tool_results' ? sent.results[0]?.isError : null).toBe(true);
    expect(result.end.kind).toBe('submitted');
  });

  it('sends a paused turn back with no new user message', async () => {
    const { model, result } = await run(
      [
        scriptedTurn(
          [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'q' } }],
          'pause_turn',
        ),
        scriptedSubmit('t', answer),
      ],
      { arm: browseArm({ maxContentTokens: 20000, searchResultTokens: 1000 }) },
    );
    expect(model.requests[1]?.messageKinds).toEqual(['user_text', 'assistant']);
    expect(result.toolCalls).toEqual([
      ['submit_answer', 1],
      ['web_search', 1],
    ]);
  });

  it('ends a refusal as an error and a full context window as a token limit', async () => {
    const refused = await run([scriptedText('no', 'refusal')]);
    expect(refused.result.end).toMatchObject({ kind: 'error', code: 'E_MODEL', stopRun: false });
    const full = await run([scriptedText('', 'model_context_window_exceeded')]);
    expect(full.result.end).toEqual({ kind: 'limit', code: 'limit_tokens' });
  });

  it('ends a failed request as an error, and stops the run on the spending limit', async () => {
    const failed = await run([scriptedFailure({ kind: 'api', message: 'status 500' })]);
    expect(failed.result.end).toEqual({
      kind: 'error',
      code: 'E_MODEL',
      message: 'status 500',
      stopRun: false,
    });
    expect(failed.budget.reservedMicroUsd).toBe(0);
    const capped = await run([scriptedFailure({ kind: 'spend_limit', message: 'limit' })]);
    expect(capped.result.end).toMatchObject({
      kind: 'error',
      code: 'E_SPEND_LIMIT',
      stopRun: true,
    });
  });

  it('stops at the request limit before sending another request', async () => {
    const { result, model } = await run(
      [scriptedToolCall('a', 'habitat_facts', {}), scriptedToolCall('b', 'habitat_facts', {})],
      { limits: { ...limits, requests: 2 } },
    );
    expect(result.end).toEqual({ kind: 'limit', code: 'limit_requests' });
    expect(model.requests).toHaveLength(2);
  });

  it('stops at the wall-clock limit, read from the injected clock', async () => {
    const { result, model } = await run(
      [scriptedToolCall('a', 'habitat_facts', {}), scriptedSubmit('b', answer)],
      { limits: { ...limits, wallMs: 50 }, clock: steppingClock(10) },
    );
    expect(result.end).toEqual({ kind: 'limit', code: 'limit_wall' });
    expect(model.requests).toHaveLength(1);
  });

  it('stops at the cumulative input token limit', async () => {
    const big = { ...ZERO_USAGE, inputTokens: 600, cacheReadTokens: 500, outputTokens: 1 };
    const { result, model } = await run(
      [
        scriptedTurn(
          [{ type: 'tool_use', id: 'a', name: 'habitat_facts', input: {} }],
          'tool_use',
          big,
        ),
        scriptedSubmit('b', answer),
      ],
      { limits: { ...limits, inputTokens: 1100 } },
    );
    expect(result.end).toEqual({ kind: 'limit', code: 'limit_tokens' });
    expect(model.requests).toHaveLength(1);
  });

  it('does not start a request the budget guard refuses, and stops the run', async () => {
    const { result, model } = await run([scriptedSubmit('a', answer)], {
      budget: new BudgetGuard(10),
    });
    expect(result.end).toMatchObject({ kind: 'error', code: 'E_BUDGET_CAP', stopRun: true });
    expect(model.requests).toHaveLength(0);
    expect(result.requests).toBe(0);
  });

  it('sums usage, cost and time from every response', async () => {
    const { result, budget } = await run(
      [scriptedToolCall('a', 'habitat_facts', {}), scriptedSubmit('b', answer)],
      { clock: steppingClock(5) },
    );
    // Two scripted turns of 1000 input and 100 output tokens at $2 and $10 per million.
    expect(result.usage).toEqual({ ...ZERO_USAGE, inputTokens: 2000, outputTokens: 200 });
    expect(result.costMicroUsd).toBe(6000);
    expect(budget.spentMicroUsd).toBe(6000);
    expect(budget.reservedMicroUsd).toBe(0);
    // Each model call and each tool call spans one clock step.
    expect(result.timing.modelMs).toBe(10);
    expect(result.timing.toolMs).toBe(5);
    expect(result.timing.totalMs).toBeGreaterThan(result.timing.modelMs + result.timing.toolMs);
  });

  it('ends a scripted run that runs out of steps as an error', async () => {
    const { result } = await run([scriptedToolCall('a', 'habitat_facts', {})]);
    expect(result.end).toMatchObject({ kind: 'error', code: 'E_MODEL', stopRun: false });
  });
});
