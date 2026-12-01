import { afterAll, describe, expect, it } from 'vitest';
import type { EntityKey, IsoDate, IsoTimestamp, RecordId } from '../contracts/ids.ts';
import type { KnownDate } from '../contracts/store.ts';
import { batch, memoryStore, part, passage, passageDraft, unwrap } from '../store/testing.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import { readPassage, type PassageOutcome, type PassageTarget } from './passage.ts';

const { store, reader } = openFixtureStore();
afterAll(() => {
  store.close();
});

const day = (text: string): IsoDate => text as IsoDate;

function read(
  target: PassageTarget,
  valid?: string,
  known: KnownDate = 'latest',
  from = reader,
): PassageOutcome {
  return unwrap(readPassage(from, target, valid === undefined ? undefined : day(valid), known));
}

const versions = reader.passageVersions('ecfr:12:1026' as EntityKey, '12 CFR 1026.43');

describe('a section by citation', () => {
  it('is the version in force on the valid date, with its validity interval', () => {
    const before = read({ citation: '12 CFR 1026.43' }, '2021-02-28');
    expect(before.kind === 'passage' && before.passage).toMatchObject({
      id: versions[1]?.id,
      citation: '12 CFR 1026.43',
      validity: { from: '2021-02-05', fromIsFloor: false, to: '2021-03-01', currentAsOf: null },
      knownFrom: '2021-02-05',
      url: 'https://www.ecfr.gov/on/2021-02-28/title-12/section-1026.43',
      truncated: false,
      match: null,
    });
    const after = read({ citation: '12 C.F.R. § 1026.43(c)' }, '2021-03-01');
    expect(after.kind === 'passage' && after.passage).toMatchObject({
      id: versions[2]?.id,
      validity: { from: '2021-03-01', to: null, currentAsOf: '2026-11-27' },
    });
  });

  it('reads the version in force from the coverage floor until the first amendment held', () => {
    const early = read({ citation: '12 CFR 1026.43' }, '2018-01-01');
    expect(early.kind === 'passage' && early.passage).toMatchObject({
      id: versions[0]?.id,
      validity: { from: '2017-01-01', fromIsFloor: true, to: '2021-02-05', currentAsOf: null },
      knownFrom: '2017-01-01',
    });
  });

  it('defaults the valid date to the source date, or to the knowledge date when earlier', () => {
    const now = read({ citation: '12 CFR 1026.43' });
    expect(now.kind === 'passage' && now.passage.url).toContain('/on/2026-11-27/');
    const then = read({ citation: '12 CFR 1026.43' }, undefined, day('2021-02-20'));
    expect(then.kind === 'passage' && then.passage).toMatchObject({
      id: versions[1]?.id,
      validity: { to: null, currentAsOf: '2021-02-20' },
    });
  });

  it('marks a version that starts on the coverage floor', () => {
    const floor = read({ citation: '12 CFR 1026.10' });
    expect(floor.kind === 'passage' && floor.passage.validity.fromIsFloor).toBe(true);
  });

  it('states coverage before the floor and after the source date, never absence', () => {
    expect(read({ citation: '12 CFR 1026.43' }, '2016-12-31')).toMatchObject({
      notFound: { family: 'coverage', code: 'before_coverage', detail: { floor: '2017-01-01' } },
    });
    expect(read({ citation: '12 CFR 1026.43' }, '2021-03-01', day('2016-06-01'))).toMatchObject({
      notFound: { code: 'before_coverage' },
    });
    expect(read({ citation: '12 CFR 1026.43' }, '2027-01-01')).toMatchObject({
      notFound: { family: 'coverage', code: 'after_coverage', detail: { lastDate: '2026-11-27' } },
    });
    expect(read({ citation: '40 CFR 60.1' })).toMatchObject({
      notFound: { family: 'coverage', code: 'outside_corpus', query: '40 CFR 60.1' },
    });
  });

  it('is outside the corpus, never not in force, when the snapshot holds no version of it', () => {
    // The fixtures hold two sections of Part 1026 and its coverage spans the whole part, so a
    // real section such as 1026.1 must not read as absent.
    for (const citation of ['12 CFR 1026.1', '12 CFR 1026.999']) {
      expect(read({ citation })).toEqual({
        kind: 'not_found',
        notFound: {
          family: 'coverage',
          code: 'outside_corpus',
          query: citation,
          detail: { nearNames: [{ key: 'ecfr:12:1026', name: '12 CFR Part 1026' }] },
        },
      });
    }
  });

  it('fails on a citation that does not parse', () => {
    const result = readPassage(reader, { citation: 'section 43' }, undefined, 'latest');
    expect(result.ok ? '' : result.error.code).toBe('E_BAD_CITATION');
  });
});

describe('a section by id', () => {
  it('reads that version at its own valid date', () => {
    const [first] = versions;
    if (first === undefined) {
      throw new Error('the fixtures hold 12 CFR 1026.43');
    }
    const outcome = read({ id: first.id });
    expect(outcome.kind === 'passage' && outcome.passage.id).toBe(first.id);
  });

  it('fails for an id no record has', () => {
    const result = readPassage(reader, { id: '0'.repeat(64) as RecordId }, undefined, 'latest');
    expect(result.ok ? '' : result.error.code).toBe('E_NO_SUCH_RECORD');
  });
});

describe('a removed section', () => {
  // Synthetic part and section: a text from 2017 removed in 2020.
  const synthetic = memoryStore();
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
          {
            kind: 'coverage',
            record: {
              scope: part(),
              kind: 'ecfr_part',
              from: day('2017-01-01'),
              to: day('2026-11-27'),
              detail: [],
              asOf: '2026-11-27T00:00:00.000Z' as IsoTimestamp,
            },
          },
          passageDraft(passage('99 CFR 1.1', '2017-01-01', '2017-01-03', 'A rule.')),
          passageDraft(passage('99 CFR 1.1', '2020-01-01', '2020-01-02', '', { removed: true })),
        ],
        { source: 'ecfr' },
      ),
    ),
  );
  const syntheticReader = unwrap(synthetic.reader());
  afterAll(() => {
    synthetic.close();
  });

  it('is not in force after its removal, with the range it was in force', () => {
    expect(read({ citation: '99 CFR 1.1' }, '2021-01-01', 'latest', syntheticReader)).toMatchObject(
      {
        notFound: {
          code: 'not_in_force',
          detail: { inForce: [{ from: '2017-01-01', to: '2020-01-01' }] },
        },
      },
    );
    // Before the removal was published, the text read as still in force.
    const known = read(
      { citation: '99 CFR 1.1' },
      '2021-01-01',
      day('2019-12-31'),
      syntheticReader,
    );
    expect(known.kind === 'passage' && known.passage.validity).toEqual({
      from: '2017-01-01',
      fromIsFloor: false,
      to: null,
      currentAsOf: '2019-12-31',
    });
    const beforeRemovalKnown = read(
      { citation: '99 CFR 1.1' },
      '2019-06-01',
      'latest',
      syntheticReader,
    );
    expect(beforeRemovalKnown.kind === 'passage' && beforeRemovalKnown.passage.validity.to).toBe(
      '2020-01-01',
    );
  });
});
