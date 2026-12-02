import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IsoDate } from '../../../src/contracts/ids.ts';
import type { StoredPassage } from '../../../src/contracts/records.ts';
import { compareIsoDates, daysBetween } from '../../../src/core/date.ts';
import { createRng } from '../../../src/core/rng.ts';
import { openBenchSnapshot, type BenchSnapshot } from '../../../src/bench/snapshot-open.ts';
import { pointInTimeTasks } from '../../../src/bench/tasks/fact-families.ts';
import {
  cikOf,
  factCells,
  FactReader,
  type FactCell,
  type IndexValue,
} from '../../../src/bench/tasks/fact-reads.ts';
import { generateTasks } from '../../../src/bench/tasks/generate.ts';
import {
  regulationTasks,
  regulationWindows,
  unanswerableTasks,
} from '../../../src/bench/tasks/other-families.ts';
import { findCompanyFacts } from '../../../src/bench/tasks/source-files.ts';
import { buildDemoSnapshot, type DemoSnapshot } from '../e2e/demo-snapshot.ts';
import { FIXTURE_BLOBS } from './cli.ts';

// The task families' rules, checked directly over the demo snapshot built from the committed
// fixtures, beyond what the byte comparison with the committed development set pins.
let demo: DemoSnapshot;
let opened: BenchSnapshot;
let texts: Map<number, string>;
let published: IsoDate;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  const snapshot = openBenchSnapshot(demo.path);
  if (!snapshot.ok) {
    throw new Error(snapshot.error.message);
  }
  opened = snapshot.value;
  texts = new Map([...findCompanyFacts(FIXTURE_BLOBS)].map(([cik, file]) => [cik, file.text]));
  const day = opened.reader.snapshot().published;
  if (day === null) {
    throw new Error('the demo snapshot has no published date');
  }
  published = day;
}, 60_000);

afterAll(() => {
  opened.close();
  demo.remove();
});

const APPLE = 320193;

function appleEps(cells: readonly FactCell[], periodClass: string, fiscalYear: number): FactCell {
  const cell = cells.find(
    (c) =>
      c.cik === APPLE &&
      c.metric.name === 'eps_diluted' &&
      c.label.periodClass === periodClass &&
      c.label.fiscalYear === fiscalYear,
  );
  if (cell === undefined) {
    throw new Error(`no Apple diluted EPS cell for ${periodClass} ${String(fiscalYear)}`);
  }
  return cell;
}

describe('point-in-time tasks', () => {
  it('skip a value that only a stock split rescaled, and keep one that was restated', () => {
    const cells = factCells(opened.reader, new Set(texts.keys()));
    const reader = new FactReader(opened.service, texts);
    // Q2 FY2020 diluted EPS: 2.55 as first reported, 0.64 after the 4:1 split of 2020.
    const split = appleEps(cells, 'Q2', 2020);
    expect(reader.index(split, 'latest')?.changes).toMatchObject({ rescaled: 1, changed: 0 });
    // Q3 FY2009 diluted EPS: 1.35 as first reported, restated later with no rescale.
    const restated = appleEps(cells, 'Q3', 2009);
    expect(reader.index(restated, 'latest')?.changes).toMatchObject({ rescaled: 0, changed: 1 });

    const made = (cell: FactCell, from: FactReader = reader): string[] =>
      pointInTimeTasks(
        { reader: from, cells: [cell], published, disagreements: [] },
        createRng('point-in-time'),
        1,
      ).map((draft) => (draft.gold.kind === 'number' ? draft.gold.value : ''));
    expect(made(split)).toEqual([]);
    expect(made(restated)).toEqual(['1.35']);

    // The fixtures hold no value both restated and rescaled; one that was is skipped as well.
    class AlsoRescaled extends FactReader {
      override index(cell: FactCell, known: 'latest' | 'as_reported'): IndexValue | undefined {
        const value = super.index(cell, known);
        return value && { ...value, changes: { ...value.changes, rescaled: 1 } };
      }
    }
    expect(made(restated, new AlsoRescaled(opened.service, texts))).toEqual([]);
  });
});

describe('unanswerable tasks', () => {
  function latestFiscalYear(cik: number): number {
    const entity = opened.reader.entities().find((e) => cikOf(e) === cik);
    if (entity === undefined) {
      throw new Error(`no entity with CIK ${String(cik)}`);
    }
    const years = opened.reader
      .fiscalPeriods(entity.key)
      .filter((p) => p.label.periodClass === 'FY')
      .map((p) => p.label.fiscalYear);
    return Math.max(...years);
  }

  it.each(['big-1', 'big-2'])(
    'never repeat a question, even at a large count (seed %s)',
    (seed) => {
      const drafts = unanswerableTasks(
        opened.reader,
        opened.service,
        published,
        createRng(seed),
        40,
      );
      const questions = drafts.map((draft) => draft.question);
      expect(new Set(questions).size).toBe(questions.length);
      // Two companies and four year offsets give at most eight future-year questions.
      expect(drafts.filter((d) => d.idPrefix === 'unanswerable-future').length).toBeLessThanOrEqual(
        8,
      );
      expect(drafts.length).toBeGreaterThan(8);
    },
  );

  it('ask only for future years that end after the published date, five to eight years out', () => {
    // A published date late enough that some projections end before it.
    for (const day of [published, '2033-01-01' as IsoDate]) {
      const drafts = unanswerableTasks(opened.reader, opened.service, day, createRng('future'), 40);
      const future = drafts.filter((draft) => draft.idPrefix === 'unanswerable-future');
      expect(future.length).toBeGreaterThan(0);
      for (const draft of future) {
        const match =
          /\(CIK (\d+)[,)].* fiscal year (\d{4}) \(expected to run from \S+ to (\S+)\)/.exec(
            draft.question,
          );
        expect(match).not.toBeNull();
        const [, cik = '', year = '', end = ''] = match ?? [];
        expect(compareIsoDates(end as IsoDate, day)).toBeGreaterThan(0);
        const ahead = Number(year) - latestFiscalYear(Number(cik));
        expect(ahead).toBeGreaterThanOrEqual(5);
        expect(ahead).toBeLessThanOrEqual(8);
        expect(draft.gold).toEqual({
          kind: 'not_found',
          reason: `fiscal year ${year} ends on ${end}, after ${day}, so no filing the question allows reports it`,
        });
      }
    }
  });
});

describe('regulation tasks', () => {
  function versionById(id: string): StoredPassage | undefined {
    for (const section of regulationWindows(opened.reader)) {
      const found = opened.reader
        .passageVersions(section.entity as StoredPassage['entity'], section.citation)
        .find((version) => version.id === id);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  it('draw dates only from versions a later held version replaced, at most 180 days in', () => {
    const sections = regulationWindows(opened.reader);
    for (const section of sections) {
      const versions = opened.reader.passageVersions(
        section.entity as StoredPassage['entity'],
        section.citation,
      );
      const last = versions.at(-1);
      for (const window of section.windows) {
        expect(window.version.id).not.toBe(last?.id);
        expect(window.version.removed).toBe(false);
        expect(daysBetween(window.from, window.to)).toBeLessThan(180);
        const next = versions[versions.findIndex((v) => v.id === window.version.id) + 1];
        expect(next).toBeDefined();
        expect(compareIsoDates(window.to, next?.validFrom ?? window.to)).toBeLessThan(0);
      }
    }
    const of43 = sections.find((section) => section.citation === '12 CFR 1026.43');
    expect(of43?.windows.map((w) => [w.from, w.to])).toEqual([
      ['2017-01-01', '2017-06-29'],
      ['2021-02-05', '2021-02-28'],
    ]);
  });

  it.each(['reg-1', 'reg-2', 'reg-3'])(
    'ask distinct questions whose days lie in those windows, never dating a floor (seed %s)',
    (seed) => {
      const sections = regulationWindows(opened.reader);
      const drafts = regulationTasks(opened.reader, createRng(seed), 30);
      expect(drafts.length).toBeGreaterThan(3);
      expect(new Set(drafts.map((d) => d.question)).size).toBe(drafts.length);
      for (const draft of drafts) {
        const citation = /text of (\d+ CFR \S+?) /.exec(draft.question)?.[1];
        const section = sections.find((s) => s.citation === citation);
        expect(section).toBeDefined();
        const days = [...draft.question.matchAll(/in force on (\d{4}-\d{2}-\d{2})/g)].map(
          (m) => m[1] as IsoDate,
        );
        expect(days.length).toBeGreaterThan(0);
        for (const day of days) {
          const inside = section?.windows.some(
            (w) => compareIsoDates(w.from, day) <= 0 && compareIsoDates(day, w.to) <= 0,
          );
          expect(inside).toBe(true);
        }
        if (draft.gold.kind === 'date') {
          const version = versionById(draft.gold.evidence[1] ?? '');
          expect(version?.validFromIsFloor).toBe(false);
          expect(version?.validFrom).toBe(draft.gold.value);
        }
      }
    },
  );
});

describe('a whole task set', () => {
  it('never repeats a question text, even when every family is asked for many', () => {
    const generated = generateTasks({
      reader: opened.reader,
      service: opened.service,
      companyFacts: texts,
      seed: 'big-1',
      counts: { lookup: 40, comparison: 30, pointInTime: 10, regulation: 30, unanswerable: 40 },
    });
    if (!generated.ok) {
      throw new Error(generated.error.message);
    }
    const questions = generated.value.tasks.map((task) => task.question);
    expect(questions.length).toBeGreaterThan(100);
    expect(new Set(questions).size).toBe(questions.length);
  }, 60_000);
});
