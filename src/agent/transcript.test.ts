import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { TranscriptEvent } from '../contracts/bench.ts';
import {
  hasCredentialShape,
  MemoryTranscript,
  REDACTED,
  redactText,
  redactValue,
  serializeTranscript,
} from './transcript.ts';

const keyShapes = [
  'sk-ant-api03-AbCdEf0123456789_-xyz',
  'sk-ant-admin01-QWERTYUIOPASDFGH',
  'sk-proj-0123456789abcdefABCDEF',
  'Bearer sk-ant-api03-zzzzzzzzzzzzzzzz',
  'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
  'x-api-key: sk-ant-api03-aaaaaaaa',
  '"authorization":"Bearer abc.def.0123456789ghijkl"',
  'Authorization: tok_0123456789abcdefghijkl',
  '"x-api-key":"sk-live-short"',
];

// Ordinary text that names the same words: 31 CFR 1010.100 speaks of bearer form, and board
// minutes of authorization.
const prose = [
  'cash and securities in bearer form, bearer instruments',
  'Bearer instruments are defined in 31 CFR 1010.100(n).',
  'Authorization: the Board may approve',
  'authorization = granted by resolution 2023-17 of the board',
  'x-api-key: see the account settings page',
];

const keyArbitrary = fc.oneof(
  fc.constantFrom(...keyShapes),
  fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/).map((tail) => `sk-ant-api03-${tail}`),
);

describe('redaction', () => {
  it.each(keyShapes)('removes the key shape %s', (key) => {
    const text = redactText(`before ${key} after`);
    expect(hasCredentialShape(text)).toBe(false);
    expect(text).toContain(REDACTED);
    expect(text.startsWith('before ')).toBe(true);
  });

  it('removes a listed secret even when it has no credential shape', () => {
    expect(redactText('token=plain-secret-value;', ['plain-secret-value'])).toBe(
      `token=${REDACTED};`,
    );
  });

  it('leaves ordinary text alone', () => {
    const text = 'Revenue was 383,285 million in FY2023 (0000320193-23-000106); sk-1 is a label.';
    expect(redactText(text)).toBe(text);
  });

  it.each(prose)(
    'leaves the prose %j alone, so tool results stay as the model saw them',
    (text) => {
      expect(hasCredentialShape(text)).toBe(false);
      expect(redactText(text)).toBe(text);
    },
  );

  it('still removes a token after a lower-case bearer when it sits in a header', () => {
    expect(redactText('authorization: bearer abcdefghij0123456789')).toBe(REDACTED);
  });

  it('redacts object keys and nested values and drops functions', () => {
    const value = redactValue({
      [keyShapes[0] ?? '']: [{ note: keyShapes[1] }],
      run: () => 1,
      n: 3,
    });
    expect(value).toEqual({ [REDACTED]: [{ note: REDACTED }], run: null, n: 3 });
  });
});

describe('transcripts', () => {
  it('serialize one event per line in order', () => {
    const sink = new MemoryTranscript();
    sink.write({ kind: 'start', atMs: 0, task: 't', arm: 'closed', trial: 1 });
    sink.write({ kind: 'reminder', atMs: 5, turn: 1 });
    const text = serializeTranscript(sink.events);
    expect(text).toBe(
      '{"kind":"start","atMs":0,"task":"t","arm":"closed","trial":1}\n' +
        '{"kind":"reminder","atMs":5,"turn":1}\n',
    );
  });

  it('never contain a key-shaped string, wherever a key is put into an event', () => {
    fc.assert(
      fc.property(
        keyArbitrary,
        fc.string(),
        fc.string(),
        fc.constantFrom('text', 'input', 'name', 'key'),
        (key, before, after, field) => {
          const planted = `${before}${key}${after}`;
          const events: TranscriptEvent[] = [
            { kind: 'start', atMs: 0, task: 't', arm: 'habitat', trial: 1 },
            {
              kind: 'tool_call',
              atMs: 1,
              turn: 1,
              name: field === 'name' ? planted : 'habitat_facts',
              input:
                field === 'input'
                  ? { query: planted, nested: [planted] }
                  : field === 'key'
                    ? { [planted]: 1 }
                    : {},
            },
            {
              kind: 'tool_result',
              atMs: 2,
              turn: 1,
              name: 'habitat_facts',
              isError: false,
              text: field === 'text' ? planted : 'ok',
            },
          ];
          const text = serializeTranscript(events);
          expect(hasCredentialShape(text)).toBe(false);
          for (const line of text.trimEnd().split('\n')) {
            expect(hasCredentialShape(JSON.stringify(JSON.parse(line)))).toBe(false);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
