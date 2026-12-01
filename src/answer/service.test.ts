import { afterAll, describe, expect, it } from 'vitest';
import type { Envelope } from '../contracts/envelope.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { EntityKey, IsoDate, IsoTimestamp } from '../contracts/ids.ts';
import {
  factsInput,
  historyInput,
  MAX_TOKENS_CEILING,
  PAGE_SIZE,
  passageInput,
  searchInput,
} from '../contracts/tools.ts';
import { addDays } from '../core/date.ts';
import type { Result } from '../core/result.ts';
import { batch, memoryStore, part, passage, passageDraft, unwrap } from '../store/testing.ts';
import { HashingEmbedder } from '../search/dense/hashing.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import { createAnswerService } from './service.ts';

const { store, reader } = openFixtureStore();
afterAll(() => {
  store.close();
});
const service = createAnswerService(reader, { embedder: null });
const snapshot = reader.snapshot().id;

function value(result: Result<Envelope, HabitatError>): Envelope {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const code = (result: Result<unknown, HabitatError>): string =>
  result.ok ? 'ok' : result.error.code;

const history = (input: Record<string, unknown>) => service.history(historyInput.parse(input));

describe('snapshot pinning', () => {
  it('serves the full id and its 12-character prefix, and refuses any other', async () => {
    const facts = { entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] };
    expect(code(service.facts(factsInput.parse({ ...facts, snapshot })))).toBe('ok');
    expect(
      code(service.facts(factsInput.parse({ ...facts, snapshot: snapshot.slice(0, 12) }))),
    ).toBe('ok');
    const other = 'f'.repeat(12);
    expect(code(service.facts(factsInput.parse({ ...facts, snapshot: other })))).toBe(
      'E_SNAPSHOT_NOT_FOUND',
    );
    expect(
      code(await service.search(searchInput.parse({ query: 'mortgage', snapshot: other }))),
    ).toBe('E_SNAPSHOT_NOT_FOUND');
    expect(
      code(service.passage(passageInput.parse({ citation: '12 CFR 1026.43', snapshot: other }))),
    ).toBe('E_SNAPSHOT_NOT_FOUND');
    expect(code(history({ citation: '12 CFR 1026.43', snapshot: other }))).toBe(
      'E_SNAPSHOT_NOT_FOUND',
    );
  });
});

describe('search routing', () => {
  it('reads a citation as a passage, as known at the request bound', async () => {
    const envelope = value(
      await service.search(searchInput.parse({ query: '12 CFR 1026.43', known: '2021-02-20' })),
    );
    expect(envelope.known).toBe('2021-02-20');
    expect(envelope.passages[0]?.validity.from).toBe('2021-02-05');
  });

  it('reads a structured query as a fact, taking the knowledge clause of the query', async () => {
    const envelope = value(
      await service.search(
        searchInput.parse({ query: 'AAPL accounts_payable FY2017 as reported' }),
      ),
    );
    expect(envelope.known).toBe('as_reported');
    expect(envelope.facts[0]?.value).toBe('49049000000');
    const clash = await service.search(
      searchInput.parse({ query: 'AAPL revenue FY2023 known 2024-01-01', known: '2025-01-01' }),
    );
    expect(code(clash)).toBe('E_BAD_INPUT');
  });

  it('refuses text-search filters on a fact query rather than ignore them', async () => {
    for (const filter of [{ entity: 'TR' }, { valid: '2023-01-01' }]) {
      const result = await service.search(
        searchInput.parse({ query: 'AAPL revenue FY2023', ...filter }),
      );
      expect(code(result)).toBe('E_BAD_INPUT');
    }
  });

  it('answers an entity filter it cannot resolve with the reason, and no hits', async () => {
    const envelope = value(
      await service.search(searchInput.parse({ query: 'mortgage', entity: 'CFR Part' })),
    );
    expect(envelope.hits).toEqual([]);
    expect(envelope.notFound[0]?.code).toBe('ambiguous_entity');
    const outside = value(
      await service.search(searchInput.parse({ query: 'mortgage', entity: 'Microsoft' })),
    );
    expect(outside.notFound[0]?.code).toBe('outside_corpus');
  });

  it('runs free text over the versions known at the bound', async () => {
    const envelope = value(
      await service.search(
        searchInput.parse({
          query: 'qualified mortgage',
          entity: '12 CFR Part 1026',
          known: '2021-02-20',
        }),
      ),
    );
    const versions = reader.passageVersions('ecfr:12:1026' as EntityKey, '12 CFR 1026.43');
    expect(envelope.hits[0]?.id).toBe(versions[1]?.id);
    expect(envelope.hits.every((hit) => hit.ref.startsWith('12 CFR'))).toBe(true);
  });
});

describe('passages by id', () => {
  it('fail through the service on a citation that does not parse', () => {
    expect(code(service.passage(passageInput.parse({ citation: 'section 43' })))).toBe(
      'E_BAD_CITATION',
    );
  });

  it('read one version', () => {
    const id = reader.passageVersions('ecfr:12:1026' as EntityKey, '12 CFR 1026.43')[1]?.id;
    const envelope = value(service.passage(passageInput.parse({ id, max_tokens: 100 })));
    expect(envelope.passages[0]?.id).toBe(id);
    expect(envelope.budget.truncated).toBe(true);
  });
});

describe('history', () => {
  it('lists every assertion of a fact with its change class, a page at a time', () => {
    const first = value(
      history({ entity: 'AAPL', metric: 'accounts_payable', period: 'FY2017', limit: 2 }),
    );
    const second = value(
      history({
        entity: 'AAPL',
        metric: 'accounts_payable',
        period: 'FY2017',
        limit: 3,
        cursor: first.nextCursor,
      }),
    );
    expect(second.nextCursor).toBe(null);
    const rows = [...first.history, ...second.history];
    expect(rows.map((row) => (row.kind === 'fact' ? `${row.class} ${row.head}` : ''))).toEqual([
      'first 49049000000',
      'confirmed 49049000000',
      'confirmed 49049000000',
      'confirmed 49049000000',
      'changed 44242000000',
    ]);
    expect(
      code(
        history({ entity: 'AAPL', metric: 'revenue', period: 'FY2023', cursor: first.nextCursor }),
      ),
    ).toBe('E_BAD_CURSOR');
  });

  it('bounds fact history by the knowledge date', () => {
    const rows = value(
      history({
        entity: 'AAPL',
        metric: 'accounts_payable',
        period: 'FY2017',
        known: '2018-03-01',
      }),
    );
    expect(rows.history).toHaveLength(2);
  });

  it('never derives a quarter, since a derived value has no assertions', () => {
    const envelope = value(
      history({ entity: 'AAPL', metric: 'operating_cash_flow', period: 'Q2 2023' }),
    );
    expect(envelope.history).toEqual([]);
    expect(envelope.notFound[0]?.code).toBe('only_year_to_date');
  });

  it('lists every version of a section known at the bound, a page at a time', () => {
    const pages = [value(history({ citation: '12 CFR 1026.43', limit: 1 }))];
    for (let page = pages[0]; page !== undefined && page.nextCursor !== null; page = pages.at(-1)) {
      pages.push(value(history({ citation: '12 CFR 1026.43', limit: 1, cursor: page.nextCursor })));
    }
    expect(pages.map((page) => page.history.length)).toEqual([1, 1, 1]);
    expect(pages.at(-1)?.history[0]).toMatchObject({
      kind: 'passage',
      validFrom: '2021-03-01',
      removed: false,
    });
    const bounded = value(history({ citation: '12 CFR 1026.43', known: '2021-02-20' }));
    expect(bounded.history.map((row) => row.kind === 'passage' && row.validFrom)).toEqual([
      '2017-01-01',
      '2021-02-05',
    ]);
  });

  it('refuses a foreign cursor, a bad citation and as_reported for a section', () => {
    expect(code(history({ citation: '12 CFR 1026.43', cursor: '1.0000000000000000' }))).toBe(
      'E_BAD_CURSOR',
    );
    expect(code(history({ citation: '12 CFR 1026.43', cursor: 'nonsense' }))).toBe('E_BAD_CURSOR');
    const page = value(history({ citation: '12 CFR 1026.43', limit: 1 }));
    const tag = page.nextCursor?.split('.')[1] ?? '';
    expect(code(history({ citation: '12 CFR 1026.43', cursor: `9.${tag}` }))).toBe('E_BAD_CURSOR');
    expect(code(history({ citation: 'section 43' }))).toBe('E_BAD_CITATION');
    expect(code(history({ citation: '12 CFR 1026.43', known: 'as_reported' }))).toBe('E_BAD_INPUT');
    expect(code(history({ entity: 'AAPL', metric: 'revenue', period: 'someday' }))).toBe(
      'E_BAD_INPUT',
    );
  });

  it('says a regulation part named as a company is outside the facts corpus', () => {
    const envelope = value(
      history({ entity: '12 CFR Part 1026', metric: 'revenue', period: 'FY2023' }),
    );
    expect(envelope.history).toEqual([]);
    expect(envelope.notFound[0]?.code).toBe('outside_corpus');
  });

  it('says a part outside the corpus, or a section it never held, is outside it', () => {
    expect(value(history({ citation: '40 CFR 60.1' })).notFound[0]?.code).toBe('outside_corpus');
    const unheld = value(history({ citation: '12 CFR 1026.1' }));
    expect(unheld.history).toEqual([]);
    expect(unheld.notFound[0]).toMatchObject({
      code: 'outside_corpus',
      detail: { nearNames: [{ key: 'ecfr:12:1026', name: '12 CFR Part 1026' }] },
    });
  });
});

describe('a full history page', () => {
  // Synthetic part: one section with a full page of versions, more than one budget holds.
  const synthetic = memoryStore();
  const start = '2000-01-01' as IsoDate;
  unwrap(
    synthetic.commit(
      batch(
        [
          {
            kind: 'entity',
            record: {
              key: part(),
              kind: 'regulation',
              name: '99 CFR Part 1',
              tickers: [],
              formerNames: [],
              attrs: [],
              asOf: '2026-11-27T00:00:00.000Z' as IsoTimestamp,
            },
          },
          ...Array.from({ length: PAGE_SIZE }, (_, i) => {
            const day = addDays(start, i * 7);
            return passageDraft(passage('99 CFR 1.1', day, day, `Version ${String(i)}.`));
          }),
          {
            kind: 'coverage',
            record: {
              scope: part(),
              kind: 'ecfr_part',
              from: start,
              to: '2026-11-27' as IsoDate,
              detail: [],
              asOf: '2026-11-27T00:00:00.000Z' as IsoTimestamp,
            },
          },
        ],
        { source: 'ecfr' },
      ),
    ),
  );
  const pages = createAnswerService(unwrap(synthetic.reader()), { embedder: null });
  afterAll(() => {
    synthetic.close();
  });

  it('ends at the last row that fits the budget, and paging still returns every row', () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let first = true;
    do {
      const input = cursor === null ? {} : { cursor };
      const page = value(pages.history(historyInput.parse({ citation: '99 CFR 1.1', ...input })));
      expect(page.budget.omittedCount).toBe(0);
      expect(page.budget.usedTokens).toBeLessThanOrEqual(MAX_TOKENS_CEILING);
      if (first) {
        expect(page.history.length).toBeLessThan(PAGE_SIZE);
        expect(page.nextCursor).not.toBeNull();
        first = false;
      }
      seen.push(...page.history.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(PAGE_SIZE);
    expect(new Set(seen).size).toBe(PAGE_SIZE);
  });
});

describe('status', () => {
  it('lists coverage for every entity and why dense search is off', () => {
    const status = service.status();
    expect(status.ok && status.value.snapshot).toBe(snapshot);
    const coverage = status.ok ? status.value.coverage : [];
    expect(coverage).toContainEqual({
      entity: 'sec:cik:0000320193',
      name: 'Apple Inc.',
      kind: 'sec_xbrl',
      from: '2009-06-27',
      to: '2026-09-26',
    });
    expect(status.ok && status.value.dense).toEqual({
      available: false,
      reason: 'no embedding model was loaded',
    });
    const missing = createAnswerService(reader, {
      embedder: null,
      embedderMissing: 'model files absent',
    });
    const reason = missing.status();
    expect(reason.ok && reason.value.dense.reason).toBe('model files absent');
  });

  it('lists each source with the time it was last checked', () => {
    store.setSourceState({
      source: 'sec',
      normalizerVersion: 1,
      checkedAt: '2026-12-01T00:00:00.000Z' as IsoTimestamp,
      detail: [],
    });
    const status = service.status();
    expect(status.ok && status.value.sources).toEqual([
      { source: 'sec', normalizerVersion: 1, checkedAt: '2026-12-01T00:00:00.000Z' },
    ]);
  });

  it('reports dense search available only when the snapshot holds the embedder vectors', () => {
    const embedder = new HashingEmbedder(16);
    const before = createAnswerService(reader, { embedder }).status();
    expect(before.ok && before.value.dense.available).toBe(false);
    store.writeChunkVectors(
      embedder.id,
      store.chunksWithoutVectors(embedder.id).map((chunk) => ({
        passage: chunk.passage,
        n: chunk.n,
        vector: embedder.embedOne(chunk.text),
      })),
    );
    const after = createAnswerService(reader, { embedder }).status();
    expect(after.ok && after.value.dense).toEqual({ available: true, reason: null });
  });
});

describe('passage reads through the service', () => {
  it('echo the knowledge bound', () => {
    const envelope = value(
      service.passage(passageInput.parse({ citation: '12 CFR 1026.43', known: '2021-02-20' })),
    );
    expect(envelope.known).toBe('2021-02-20');
  });
});
