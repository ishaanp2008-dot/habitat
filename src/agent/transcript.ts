import type { TranscriptEvent } from '../contracts/bench.ts';

/** What replaces a credential-shaped string in anything the harness writes. */
export const REDACTED = '[redacted]';

// A token: at least 20 token characters with a digit among them. Prose such as "bearer
// instruments" or "Authorization: the Board" never has that shape, and the corpus uses both.
const token = String.raw`(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}`;

// Shapes a credential can take in text: an Anthropic key, any `sk-` style secret key, a token
// after `Bearer` (capitalised, as in a header), and an `x-api-key` or `authorization` header whose
// value is itself an `sk-` key or a token. The run's own key is also removed by value.
const credentialPatterns: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/gi,
  new RegExp(String.raw`\bBearer\s+${token}`, 'g'),
  new RegExp(
    String.raw`\b(?:x-api-key|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?` +
      String.raw`(?:sk-[A-Za-z0-9_-]+|${token})`,
    'gi',
  ),
];

/** Whether `text` contains anything shaped like a credential. */
export function hasCredentialShape(text: string): boolean {
  return credentialPatterns.some((pattern) =>
    new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text),
  );
}

/**
 * `text` with every credential-shaped substring, and every occurrence of each string in
 * `secrets`, replaced by `REDACTED`. The result never contains a credential shape that the input
 * did not build out of ordinary text around a replacement.
 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join(REDACTED);
    }
  }
  // Replacing can join two fragments into a new match, so repeat until nothing changes.
  for (;;) {
    let next = out;
    for (const pattern of credentialPatterns) {
      next = next.replace(pattern, REDACTED);
    }
    if (next === out) {
      return out;
    }
    out = next;
  }
}

/**
 * A deep copy of a JSON-like value with every string, and every object key, passed through
 * `redactText`. Values that are not plain data (functions, symbols) become null.
 */
export function redactValue(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === 'string') {
    return redactText(value, secrets);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactValue(item, secrets));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[redactText(key, secrets)] = redactValue(item, secrets);
    }
    return out;
  }
  return null;
}

/**
 * The JSONL text of a transcript: one event per line, in order, each line ending in `\n`. Every
 * string in every event is redacted first, so no credential-shaped string reaches the output.
 */
export function serializeTranscript(
  events: readonly TranscriptEvent[],
  secrets: readonly string[] = [],
): string {
  return events.map((event) => `${JSON.stringify(redactValue(event, secrets))}\n`).join('');
}

/** Receives transcript events in the order they happen. */
export interface TranscriptSink {
  write(event: TranscriptEvent): void;
}

/** A sink that keeps every event in memory, in order. */
export class MemoryTranscript implements TranscriptSink {
  readonly #events: TranscriptEvent[] = [];

  /** Appends `event`. */
  write(event: TranscriptEvent): void {
    this.#events.push(event);
  }

  /** The events written so far, in order. */
  get events(): readonly TranscriptEvent[] {
    return this.#events;
  }
}
