import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../core/tokens.ts';
import { SYSTEM_PROMPT } from './arms.ts';
import { DRY_ANSWER, DRY_MODEL_ID, DRY_TOOL, DryRunModel, dryScript, requestText } from './dry.ts';
import type { ModelRequest } from './model.ts';

const request: ModelRequest = {
  system: SYSTEM_PROMPT,
  messages: [{ kind: 'user_text', text: 'Synthetic question: what value?' }],
  tools: [{ kind: 'client', name: 'x', description: 'a tool', inputSchema: { type: 'object' } }],
  maxTokens: 1000,
};

describe('the dry-run model', () => {
  it('calls habitat_search with the question in the habitat arm, then submits not_found', () => {
    const question = 'q'.repeat(600);
    const [call, submit] = dryScript('habitat', question);
    expect(call?.kind === 'turn' && call.turn.content[0]).toEqual({
      type: 'tool_use',
      id: 'dry-1',
      name: DRY_TOOL,
      input: { query: 'q'.repeat(512) },
    });
    expect(submit?.kind === 'turn' && submit.turn.content[0]).toMatchObject({
      name: 'submit_answer',
      input: DRY_ANSWER,
    });
  });

  it('submits not_found at once in the other arms', () => {
    for (const arm of ['browse', 'closed'] as const) {
      const steps = dryScript(arm, 'question');
      expect(steps).toHaveLength(1);
      expect(steps[0]?.kind === 'turn' && steps[0].turn.content[0]).toMatchObject({
        name: 'submit_answer',
      });
    }
  });

  it('reports the pinned estimate of what was sent and returned as its usage', async () => {
    const model = new DryRunModel(dryScript('closed', 'question'));
    expect(model.model).toBe(DRY_MODEL_ID);
    const turn = await model.turn(request);
    if (!turn.ok) {
      throw new Error(turn.error.message);
    }
    expect(turn.value.usage.inputTokens).toBe(estimateTokens(requestText(request)));
    expect(turn.value.usage.outputTokens).toBe(estimateTokens(JSON.stringify(turn.value.content)));
    expect(turn.value.usage.cacheReadTokens).toBe(0);
    const past = await model.turn(request);
    expect(past.ok).toBe(false);
  });

  it('counts every message kind in the request text', () => {
    const text = requestText({
      ...request,
      messages: [
        { kind: 'user_text', text: 'A' },
        {
          kind: 'tool_results',
          results: [{ toolUseId: 't', isError: false, text: 'B' }],
          text: 'C',
        },
      ],
    });
    expect(text).toContain('ABC');
    expect(text.startsWith(SYSTEM_PROMPT)).toBe(true);
  });
});
