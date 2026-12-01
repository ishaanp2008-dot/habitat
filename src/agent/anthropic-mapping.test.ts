import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnthropicModel, toFailure, toUsage } from './anthropic.ts';
import { SUBMIT_ANSWER_TOOL } from './arms.ts';
import {
  fakeFetch,
  messageStream,
  streamResponse,
  type CapturedRequest,
} from './fake-transport.ts';
import type { ModelClient, ModelRequest } from './model.ts';

// The SDK reads Date.now while it times a request; a Date whose clock stands at zero keeps the
// test off the real one. Responses come from a fake fetch, so nothing leaves the process.
class FixedDate extends Date {
  static override now(): number {
    return 0;
  }
}
beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const testKey = 'sk-ant-test-0000000000000000000000';

function client(fetchImpl: typeof fetch): ModelClient {
  const built = createAnthropicModel(
    {
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      maxRetries: 0,
      timeoutMs: 1000,
      fetch: fetchImpl,
      baseUrl: 'http://fake.invalid',
    },
    { ANTHROPIC_API_KEY: testKey },
  );
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  return built.value;
}

const request: ModelRequest = {
  system: 'system prompt',
  messages: [{ kind: 'user_text', text: 'What is x?' }],
  tools: [SUBMIT_ANSWER_TOOL],
  maxTokens: 16000,
};

describe('response blocks', () => {
  it('map server tool results with their error codes, thinking, and other blocks', async () => {
    const caller = { type: 'direct' };
    const blocks = [
      { type: 'thinking', thinking: '', signature: 'sig' },
      {
        type: 'web_search_tool_result',
        tool_use_id: 's1',
        caller,
        content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
      },
      { type: 'web_search_tool_result', tool_use_id: 's2', caller, content: [] },
      {
        type: 'web_fetch_tool_result',
        tool_use_id: 's3',
        caller,
        content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_allowed' },
      },
      {
        type: 'web_fetch_tool_result',
        tool_use_id: 's4',
        caller,
        content: {
          type: 'web_fetch_result',
          url: 'https://example.invalid/',
          retrieved_at: null,
          content: {
            type: 'document',
            source: { type: 'text', media_type: 'text/plain', data: 'x' },
            title: null,
            citations: null,
          },
        },
      },
      {
        type: 'code_execution_tool_result',
        tool_use_id: 's5',
        content: { type: 'code_execution_tool_result_error', error_code: 'unavailable' },
      },
    ];
    const model = client(
      fakeFetch(() => streamResponse(messageStream(blocks, 'end_turn', { output_tokens: 1 })), []),
    );
    const result = await model.turn(request);
    expect(result.ok ? result.value.content : result.error).toEqual([
      { type: 'thinking' },
      {
        type: 'server_tool_result',
        toolUseId: 's1',
        name: 'web_search',
        errorCode: 'max_uses_exceeded',
      },
      { type: 'server_tool_result', toolUseId: 's2', name: 'web_search', errorCode: null },
      {
        type: 'server_tool_result',
        toolUseId: 's3',
        name: 'web_fetch',
        errorCode: 'url_not_allowed',
      },
      { type: 'server_tool_result', toolUseId: 's4', name: 'web_fetch', errorCode: null },
      { type: 'other', blockType: 'code_execution_tool_result' },
    ]);
  });

  it('report a response with an unknown stop reason as a failure', async () => {
    const model = client(
      fakeFetch(() => streamResponse(messageStream([], 'something_new', { output_tokens: 1 })), []),
    );
    const result = await model.turn(request);
    expect(result.ok ? null : result.error.message).toContain('no known stop reason');
  });

  it('rebuild text and tool calls of a turn that carries no replay data', async () => {
    const captured: CapturedRequest[] = [];
    const end = messageStream([{ type: 'text', text: 'x' }], 'end_turn', { output_tokens: 1 });
    const model = client(fakeFetch(() => streamResponse(end), captured));
    await model.turn({
      ...request,
      messages: [
        ...request.messages,
        {
          kind: 'assistant',
          turn: {
            content: [
              { type: 'thinking' },
              { type: 'text', text: 'checking' },
              { type: 'tool_use', id: 't1', name: 'submit_answer', input: { kind: 'text' } },
            ],
            stopReason: 'tool_use',
            usage: toUsage({
              cache_creation: null,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              inference_geo: null,
              input_tokens: 0,
              output_tokens: 0,
              output_tokens_details: null,
              server_tool_use: null,
              service_tier: null,
              speed: null,
            }),
            replay: null,
          },
        },
      ],
    });
    const messages = captured[0]?.body.messages as Record<string, unknown>[];
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 't1', name: 'submit_answer', input: { kind: 'text' } },
      ],
    });
    expect(captured[0]?.body).not.toHaveProperty('container');
  });
});

describe('failures', () => {
  it('report a connection failure as an api failure', async () => {
    const model = client(() => Promise.reject(new TypeError('connection refused')));
    const result = await model.turn(request);
    expect(result.ok ? null : result.error).toMatchObject({ kind: 'api' });
  });

  it('redact listed secrets and key shapes from any error message', () => {
    expect(toFailure(new Error(`bad key ${testKey} and secret-1`), ['secret-1'])).toEqual({
      kind: 'api',
      message: 'Error: bad key [redacted] and [redacted]',
    });
    expect(toFailure('thrown text', [])).toEqual({ kind: 'api', message: 'unknown failure' });
  });
});

describe('usage mapping', () => {
  it('splits cache writes by lifetime when the response breaks them down', () => {
    expect(
      toUsage({
        cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 },
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: null,
        inference_geo: null,
        input_tokens: 1,
        output_tokens: 2,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      }),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheWrite5mTokens: 4,
      cacheWrite1hTokens: 6,
      cacheReadTokens: 0,
      webSearchRequests: 0,
      webFetchRequests: 0,
    });
  });
});
