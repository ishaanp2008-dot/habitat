import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnthropicModel } from './anthropic.ts';
import { SUBMIT_ANSWER_TOOL, browseArm } from './arms.ts';
import {
  fakeFetch,
  messageStream,
  streamResponse,
  type CapturedRequest,
} from './fake-transport.ts';
import type { ModelClient, ModelRequest } from './model.ts';
import { hasCredentialShape } from './transcript.ts';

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

describe('the Anthropic client', () => {
  it('refuses to start without a usable key, before any request', () => {
    for (const value of [undefined, '', 'disabled']) {
      const built = createAnthropicModel(
        { model: 'm', effort: 'medium', maxRetries: 0, timeoutMs: 1 },
        { ANTHROPIC_API_KEY: value },
      );
      expect(built.ok).toBe(false);
    }
  });

  it('streams a turn and maps content, stop reason and every usage field', async () => {
    const captured: CapturedRequest[] = [];
    const model = client(
      fakeFetch(
        () =>
          streamResponse(
            messageStream(
              [
                { type: 'text', text: 'Looking it up.' },
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'submit_answer',
                  input: { kind: 'number' },
                },
              ],
              'tool_use',
              {
                input_tokens: 30,
                output_tokens: 7,
                cache_creation_input_tokens: 12,
                cache_read_input_tokens: 25,
                server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
              },
            ),
          ),
        captured,
      ),
    );
    const result = await model.turn(request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.stopReason).toBe('tool_use');
    expect(result.value.content).toEqual([
      { type: 'text', text: 'Looking it up.' },
      { type: 'tool_use', id: 'toolu_1', name: 'submit_answer', input: { kind: 'number' } },
    ]);
    expect(result.value.usage).toEqual({
      inputTokens: 30,
      outputTokens: 7,
      cacheWrite5mTokens: 12,
      cacheWrite1hTokens: 0,
      cacheReadTokens: 25,
      webSearchRequests: 2,
      webFetchRequests: 1,
    });
    const body = captured[0]?.body ?? {};
    expect(captured[0]?.url).toBe('http://fake.invalid/v1/messages');
    expect(body.stream).toBe(true);
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.max_tokens).toBe(16000);
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config).toEqual({ effort: 'medium' });
    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system).toEqual([
      { type: 'text', text: 'system prompt', cache_control: { type: 'ephemeral' } },
    ]);
    expect(body.tools).toEqual([
      {
        name: 'submit_answer',
        description: SUBMIT_ANSWER_TOOL.kind === 'client' ? SUBMIT_ANSWER_TOOL.description : '',
        input_schema: SUBMIT_ANSWER_TOOL.kind === 'client' ? SUBMIT_ANSWER_TOOL.inputSchema : {},
      },
    ]);
    expect(body).not.toHaveProperty('temperature');
  });

  it('sends an earlier turn back unchanged, tool results in one message, and the container id', async () => {
    const captured: CapturedRequest[] = [];
    const first = messageStream(
      [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
        { type: 'tool_use', id: 'toolu_9', name: 'habitat_facts', input: { a: 1 } },
      ],
      'tool_use',
      { output_tokens: 3 },
      { id: 'container_7', expires_at: '2026-12-01T00:00:00Z' },
    );
    const second = messageStream([{ type: 'text', text: 'done' }], 'end_turn', {
      output_tokens: 1,
    });
    const model = client(
      fakeFetch((call) => streamResponse(call === 1 ? first : second), captured),
    );
    const firstTurn = await model.turn(request);
    if (!firstTurn.ok) throw new Error(firstTurn.error.message);
    expect(firstTurn.value.content[0]).toEqual({
      type: 'server_tool_use',
      id: 'srvtoolu_1',
      name: 'web_search',
      input: { query: 'q' },
    });
    await model.turn({
      ...request,
      messages: [
        ...request.messages,
        { kind: 'assistant', turn: firstTurn.value },
        {
          kind: 'tool_results',
          results: [{ toolUseId: 'toolu_9', isError: true, text: 'E_BAD_INPUT: no' }],
        },
      ],
    });
    const body = captured[1]?.body ?? {};
    const messages = body.messages as Record<string, unknown>[];
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
        { type: 'tool_use', id: 'toolu_9', name: 'habitat_facts', input: { a: 1 } },
      ],
    });
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_9', is_error: true, content: 'E_BAD_INPUT: no' },
      ],
    });
    expect(body.container).toBe('container_7');
  });

  it('sends server tool definitions exactly as the arm gives them', async () => {
    const captured: CapturedRequest[] = [];
    const end = messageStream([{ type: 'text', text: 'x' }], 'end_turn', { output_tokens: 1 });
    const model = client(fakeFetch(() => streamResponse(end), captured));
    const arm = browseArm({ maxContentTokens: 50000, searchResultTokens: 10000 });
    await model.turn({ ...request, tools: arm.tools });
    expect(captured[0]?.body.tools).toEqual(
      arm.tools.map((tool) => (tool.kind === 'server' ? tool.definition : null)),
    );
  });

  it('reports the spending limit as its own failure, with no key in the message', async () => {
    const captured: CapturedRequest[] = [];
    const model = client(
      fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: `limit reached for ${testKey}`,
                details: { error_code: 'enforced_spend_limit_reached' },
              },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          ),
        captured,
      ),
    );
    const result = await model.turn(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('spend_limit');
    expect(result.error.message).toContain('429');
    expect(result.error.message).not.toContain(testKey);
    expect(hasCredentialShape(result.error.message)).toBe(false);
    expect(
      captured[0]?.headers.get('authorization') ?? captured[0]?.headers.get('x-api-key'),
    ).toContain(testKey);
  });

  it('reports a server error after its retries as an api failure', async () => {
    const model = client(
      fakeFetch(
        () =>
          new Response(
            JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }),
            {
              status: 500,
              headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
            },
          ),
        [],
      ),
    );
    const result = await model.turn(request);
    expect(result.ok ? null : result.error.kind).toBe('api');
  });
});
