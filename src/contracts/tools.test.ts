import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_SEARCH_K,
  factsInput,
  historyInput,
  MAX_CITATIONS,
  MAX_QUERY_CHARS,
  passageInput,
  searchInput,
  statusInput,
  submitAnswerInput,
  SUBMIT_ANSWER,
  TOOLS,
} from './tools.ts';

const id = 'a'.repeat(64);

function issueCodes(result: { success: boolean; error?: z.ZodError }): string[] {
  return result.error?.issues.map((issue) => issue.code) ?? [];
}

function names(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i)}`);
}

describe('tool definitions', () => {
  it('are the five read-only tools in a fixed order', () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      'habitat_search',
      'habitat_facts',
      'habitat_passage',
      'habitat_history',
      'habitat_status',
    ]);
  });

  it('convert to JSON Schema the way the MCP SDK converts them', () => {
    for (const tool of [...TOOLS, SUBMIT_ANSWER]) {
      const schema = z.toJSONSchema(tool.inputSchema, { io: 'input', target: 'draft-7' });
      expect(schema.type, tool.name).toBe('object');
      expect(schema.additionalProperties, tool.name).toBe(false);
    }
  });
});

describe('caps', () => {
  it('accept 200 fact cells and reject 201 as too_big', () => {
    const ok = factsInput.safeParse({
      entities: names(10, 'e'),
      metrics: names(20, 'm'),
      periods: ['FY2023'],
    });
    expect(ok.success).toBe(true);
    const over = factsInput.safeParse({
      entities: names(3, 'e'),
      metrics: names(67, 'm'),
      periods: ['FY2023'],
    });
    expect(issueCodes(over)).toEqual(['too_big']);
  });

  it('reject a search k above 50 and a query over 512 characters as too_big', () => {
    expect(searchInput.safeParse({ query: 'apr', k: 50 }).success).toBe(true);
    expect(issueCodes(searchInput.safeParse({ query: 'apr', k: 51 }))).toEqual(['too_big']);
    const long = 'x'.repeat(MAX_QUERY_CHARS + 1);
    expect(issueCodes(searchInput.safeParse({ query: long }))).toEqual(['too_big']);
    expect(searchInput.safeParse({ query: long.slice(1) }).success).toBe(true);
  });

  it('reject a history page above 200 rows and a token budget above 8,000 as too_big', () => {
    const cell = { entity: 'AAPL', metric: 'revenue', period: 'FY2023' };
    expect(historyInput.safeParse({ ...cell, limit: 200 }).success).toBe(true);
    expect(issueCodes(historyInput.safeParse({ ...cell, limit: 201 }))).toEqual(['too_big']);
    expect(searchInput.safeParse({ query: 'apr', max_tokens: 8000 }).success).toBe(true);
    expect(issueCodes(searchInput.safeParse({ query: 'apr', max_tokens: 8001 }))).toEqual([
      'too_big',
    ]);
  });
});

describe('input validation', () => {
  it('fills defaults and parses dates into calendar dates', () => {
    const parsed = searchInput.parse({ query: 'ability to repay', valid: '2021-03-01' });
    expect(parsed).toEqual({
      query: 'ability to repay',
      valid: '2021-03-01',
      known: 'latest',
      k: DEFAULT_SEARCH_K,
      max_tokens: DEFAULT_MAX_TOKENS,
    });
  });

  it('rejects dates that do not exist and knowledge bounds that are not dates or keywords', () => {
    expect(searchInput.safeParse({ query: 'x', valid: '2023-02-29' }).success).toBe(false);
    expect(searchInput.safeParse({ query: 'x', known: 'yesterday' }).success).toBe(false);
    expect(searchInput.safeParse({ query: 'x', known: 'as_reported' }).success).toBe(false);
    expect(
      factsInput.safeParse({
        entities: ['a'],
        metrics: ['b'],
        periods: ['c'],
        known: 'as_reported',
      }).success,
    ).toBe(true);
  });

  it('says what a knowledge bound accepts when it is neither a keyword nor a real date', () => {
    const message = (result: { error?: { issues: readonly { message: string }[] } }) =>
      result.error?.issues.map((issue) => issue.message);
    for (const known of ['yesterday', '2023-02-30']) {
      expect(message(searchInput.safeParse({ query: 'x', known }))).toEqual([
        'expected latest or a calendar date YYYY-MM-DD',
      ]);
      const facts = { entities: ['a'], metrics: ['b'], periods: ['c'], known };
      expect(message(factsInput.safeParse(facts))).toEqual([
        'expected latest, as_reported or a calendar date YYYY-MM-DD',
      ]);
    }
  });

  it('rejects unknown keys, so a misspelled parameter is never silently ignored', () => {
    expect(issueCodes(statusInput.safeParse({ snapshots: 'abc' }))).toEqual(['unrecognized_keys']);
    expect(searchInput.safeParse({ query: 'x', maxTokens: 100 }).success).toBe(false);
  });

  it('accepts a snapshot id in full or as its 12-character prefix only', () => {
    expect(statusInput.safeParse({ snapshot: id }).success).toBe(true);
    expect(statusInput.safeParse({ snapshot: id.slice(0, 12) }).success).toBe(true);
    expect(statusInput.safeParse({ snapshot: id.slice(0, 13) }).success).toBe(false);
  });

  it('requires exactly one of citation and id for a passage', () => {
    expect(passageInput.safeParse({ citation: '12 CFR 1026.43' }).success).toBe(true);
    expect(passageInput.safeParse({ id }).success).toBe(true);
    expect(passageInput.safeParse({}).success).toBe(false);
    expect(passageInput.safeParse({ citation: '12 CFR 1026.43', id }).success).toBe(false);
    expect(passageInput.safeParse({ id: 'A'.repeat(64) }).success).toBe(false);
  });

  it('requires a whole fact cell or a citation alone for history', () => {
    expect(historyInput.safeParse({ citation: '12 CFR 1026.43' }).success).toBe(true);
    expect(historyInput.safeParse({ entity: 'AAPL', metric: 'revenue' }).success).toBe(false);
    expect(
      historyInput.safeParse({
        entity: 'AAPL',
        metric: 'revenue',
        period: 'FY2023',
        citation: '12 CFR 1026.43',
      }).success,
    ).toBe(false);
  });
});

describe('submit_answer', () => {
  it.each([
    { kind: 'number', value: '383,285 million', unit: 'USD', citations: ['0000320193-23-000106'] },
    { kind: 'date', value: '2023-11-03', citations: [] },
    { kind: 'text', value: '12 CFR 1026.43(c)', citations: ['12 CFR 1026.43'] },
    { kind: 'not_found', value: '', citations: [] },
  ])('accepts a $kind answer', (answer) => {
    expect(submitAnswerInput.parse(answer)).toEqual(answer);
  });

  it.each([
    ['an unknown kind', { kind: 'maybe', value: '1', citations: [] }],
    ['a missing kind', { value: '1', citations: [] }],
    ['a numeric value', { kind: 'number', value: 1, citations: [] }],
    ['missing citations', { kind: 'number', value: '1' }],
    ['citations that are not a list', { kind: 'number', value: '1', citations: 'x' }],
    ['an empty unit', { kind: 'number', value: '1', unit: '', citations: [] }],
    ['an unknown key', { kind: 'number', value: '1', citations: [], confidence: 0.9 }],
    ['too many citations', { kind: 'text', value: 'x', citations: names(MAX_CITATIONS + 1, 'c') }],
  ])('rejects %s', (_, answer) => {
    expect(submitAnswerInput.safeParse(answer).success).toBe(false);
  });
});
