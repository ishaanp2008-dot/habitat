import { describe, expect, it } from 'vitest';
import { SUBMIT_ANSWER, submitAnswerInput } from '../contracts/tools.ts';
import {
  BROWSE_BLOCKED_DOMAINS,
  browseArm,
  CLOSED_ARM,
  FakeToolProvider,
  habitatArm,
  NO_SERVER_TOOLS,
  SUBMIT_ANSWER_TOOL,
  SYSTEM_PROMPT,
} from './arms.ts';

const objectSchema = { type: 'object', properties: {}, additionalProperties: false };

function provider(names: readonly string[]): FakeToolProvider {
  return new FakeToolProvider(
    names.map((name) => ({
      name,
      description: `the ${name} tool`,
      inputSchema: objectSchema,
      handler: () => ({ isError: false, text: `${name} ok` }),
    })),
  );
}

describe('arms', () => {
  it('offer exactly the protocol tool sets', () => {
    const habitat = habitatArm(provider(['habitat_status', 'habitat_facts']));
    const browse = browseArm({ maxContentTokens: 50000, searchResultTokens: 8000 });
    expect(habitat.tools.map((tool) => tool.name)).toEqual(['habitat_facts', 'habitat_status']);
    expect(browse.tools.map((tool) => tool.name)).toEqual(['web_search', 'web_fetch']);
    expect(CLOSED_ARM.tools).toEqual([]);
    expect(habitat.serverBounds).toEqual(NO_SERVER_TOOLS);
    expect(CLOSED_ARM.serverBounds).toEqual(NO_SERVER_TOOLS);
  });

  it('carry no prompt of their own, so the system prompt cannot differ between arms', () => {
    const arms = [
      habitatArm(provider(['a'])),
      browseArm({ maxContentTokens: 20000, searchResultTokens: 1 }),
      CLOSED_ARM,
    ];
    for (const arm of arms) {
      expect(Object.keys(arm).sort()).toEqual(['name', 'provider', 'serverBounds', 'tools']);
    }
    expect(SYSTEM_PROMPT).toContain('not_found');
    expect(SYSTEM_PROMPT).toContain('submit_answer');
    expect(SYSTEM_PROMPT).not.toMatch(/habitat|web_search|web_fetch/i);
  });

  it('pin the browse tool versions and parameters of the protocol', () => {
    const browse = browseArm({
      maxContentTokens: 100000,
      searchResultTokens: 12000,
      extraBlockedDomains: ['mirror.example'],
    });
    const blocked = [...BROWSE_BLOCKED_DOMAINS, 'mirror.example'];
    expect(browse.tools).toEqual([
      {
        kind: 'server',
        name: 'web_search',
        definition: {
          type: 'web_search_20260318',
          name: 'web_search',
          max_uses: 10,
          blocked_domains: blocked,
        },
      },
      {
        kind: 'server',
        name: 'web_fetch',
        definition: {
          type: 'web_fetch_20260318',
          name: 'web_fetch',
          max_uses: 15,
          max_content_tokens: 100000,
          use_cache: false,
          blocked_domains: blocked,
        },
      },
    ]);
    expect(browse.serverBounds).toEqual({
      searchUses: 10,
      searchResultTokens: 12000,
      fetchUses: 15,
      fetchContentTokens: 100000,
    });
  });

  it('keep the default caller unless the direct-caller ablation is asked for', () => {
    const direct = browseArm({
      maxContentTokens: 20000,
      searchResultTokens: 1,
      directCallerOnly: true,
    });
    for (const tool of direct.tools) {
      expect(tool.kind === 'server' ? tool.definition.allowed_callers : null).toEqual(['direct']);
    }
    const standard = browseArm({ maxContentTokens: 20000, searchResultTokens: 1 });
    for (const tool of standard.tools) {
      expect(tool.kind === 'server' ? tool.definition : {}).not.toHaveProperty('allowed_callers');
    }
  });

  it('refuse a provider that defines submit_answer', () => {
    expect(() => habitatArm(provider(['submit_answer']))).toThrow(/submit_answer/);
  });
});

describe('submit_answer', () => {
  it('is the contract tool with a JSON Schema that has no draft marker', () => {
    expect(SUBMIT_ANSWER_TOOL.name).toBe(SUBMIT_ANSWER.name);
    expect(SUBMIT_ANSWER_TOOL.kind).toBe('client');
    if (SUBMIT_ANSWER_TOOL.kind !== 'client') return;
    expect(SUBMIT_ANSWER_TOOL.description).toBe(SUBMIT_ANSWER.description);
    expect(SUBMIT_ANSWER_TOOL.inputSchema).not.toHaveProperty('$schema');
    expect(SUBMIT_ANSWER_TOOL.inputSchema).toMatchObject({
      type: 'object',
      required: ['kind', 'value', 'citations'],
      additionalProperties: false,
    });
  });

  it('has a schema that lists the same answer kinds the validator accepts', () => {
    const schema = SUBMIT_ANSWER_TOOL.kind === 'client' ? SUBMIT_ANSWER_TOOL.inputSchema : {};
    const kinds = (schema.properties as { kind: { enum: string[] } }).kind.enum;
    for (const kind of kinds) {
      expect(submitAnswerInput.safeParse({ kind, value: '', citations: [] }).success).toBe(true);
    }
    expect(submitAnswerInput.safeParse({ kind: 'guess', value: '', citations: [] }).success).toBe(
      false,
    );
  });
});

describe('the fake tool provider', () => {
  it('answers with the handler, records calls, and errors on an unknown tool', async () => {
    const fake = provider(['habitat_facts']);
    await expect(fake.call('habitat_facts', { a: 1 })).resolves.toEqual({
      isError: false,
      text: 'habitat_facts ok',
    });
    await expect(fake.call('nope', {})).resolves.toMatchObject({ isError: true });
    expect(fake.calls).toEqual([
      { name: 'habitat_facts', input: { a: 1 } },
      { name: 'nope', input: {} },
    ]);
    expect(fake.tools()).toEqual([
      { name: 'habitat_facts', description: 'the habitat_facts tool', inputSchema: objectSchema },
    ]);
  });
});
