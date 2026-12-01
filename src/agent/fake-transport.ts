/** A request the fake transport received: its URL, headers and parsed JSON body. */
export interface CapturedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function sse(events: readonly Record<string, unknown>[]): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

/**
 * The server-sent events of one streamed response holding `blocks`, in the order the API sends
 * them: `message_start`, each block's start, deltas and stop, then `message_delta` with the stop
 * reason and `usage`, then `message_stop`. Text and the input of client and server tool calls
 * arrive as deltas, as they do from the API; any other block arrives whole in its start event.
 */
export function messageStream(
  blocks: readonly Record<string, unknown>[],
  stopReason: string,
  usage: Record<string, unknown>,
  container: Record<string, unknown> | null = null,
): string {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        container,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation: null,
          server_tool_use: null,
          output_tokens_details: null,
          inference_geo: null,
          service_tier: 'standard',
          speed: null,
        },
      },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      events.push(
        { type: 'content_block_start', index, content_block: { ...block, input: {} } },
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        },
      );
    } else if (block.type === 'text') {
      events.push(
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } },
      );
    } else {
      events.push({ type: 'content_block_start', index, content_block: block });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push(
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage },
    { type: 'message_stop' },
  );
  return sse(events);
}

/**
 * A `fetch` that records every request in `captured` and answers the n-th one (from 1) with
 * `respond(n)`. It never opens a connection.
 */
export function fakeFetch(
  respond: (call: number) => Response,
  captured: CapturedRequest[],
): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init);
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    captured.push({ url: request.url, headers: request.headers, body });
    return Promise.resolve(respond(captured.length));
  };
}

/** A 200 response carrying `text` as an event stream. */
export function streamResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
