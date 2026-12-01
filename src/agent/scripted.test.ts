import { describe, expect, it } from 'vitest';
import { SUBMIT_ANSWER_TOOL } from './arms.ts';
import type { ModelRequest } from './model.ts';
import { ScriptedModel, scriptedFailure, scriptedText, SCRIPTED_USAGE } from './scripted.ts';

const request: ModelRequest = {
  system: 'system',
  messages: [{ kind: 'user_text', text: 'question' }],
  tools: [SUBMIT_ANSWER_TOOL],
  maxTokens: 100,
};

describe('the scripted model', () => {
  it('replays its steps in order and records each request', async () => {
    const model = new ScriptedModel(
      [scriptedText('one'), scriptedFailure({ kind: 'api', message: 'down' })],
      'scripted-test',
    );
    const first = await model.turn(request);
    const second = await model.turn({ ...request, maxTokens: 50 });
    expect(first).toEqual({
      ok: true,
      value: {
        content: [{ type: 'text', text: 'one' }],
        stopReason: 'end_turn',
        usage: SCRIPTED_USAGE,
        replay: null,
      },
    });
    expect(second).toEqual({ ok: false, error: { kind: 'api', message: 'down' } });
    expect(model.model).toBe('scripted-test');
    expect(model.requests).toEqual([
      {
        system: 'system',
        messageKinds: ['user_text'],
        lastMessage: { kind: 'user_text', text: 'question' },
        toolNames: ['submit_answer'],
        maxTokens: 100,
      },
      {
        system: 'system',
        messageKinds: ['user_text'],
        lastMessage: { kind: 'user_text', text: 'question' },
        toolNames: ['submit_answer'],
        maxTokens: 50,
      },
    ]);
  });

  it('fails a request past the end of its script instead of hanging', async () => {
    const model = new ScriptedModel([]);
    const result = await model.turn(request);
    expect(result.ok ? null : result.error.kind).toBe('api');
  });
});
