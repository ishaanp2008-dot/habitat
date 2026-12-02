import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ArmName } from '../contracts/bench.ts';
import {
  BAR_WIDTH,
  CHART_FOOTNOTE,
  barSegments,
  escapeXml,
  labelFits,
  renderChart,
} from './report-chart.ts';
import type { ArmSummary, ReportSummary } from './report.ts';

function arm(name: ArmName, counts: Partial<ArmSummary> = {}): ArmSummary {
  const base = {
    correct: 0,
    wrong: 0,
    abstained: 0,
    noSubmission: 0,
    limitOrError: 0,
    ...counts,
  };
  const answerable =
    base.correct + base.wrong + base.abstained + base.noSubmission + base.limitOrError;
  return {
    arm: name,
    trials: answerable + 2,
    answerableTrials: answerable,
    accuracy: null,
    unanswerableTrials: 2,
    abstainedUnanswerable: 2,
    costMicroUsd: 12_345,
    promptTokens: 1000,
    outputTokens: 100,
    p50Ms: 4_250,
    p95Ms: 9_000,
    ...base,
  };
}

function summary(overrides: Partial<ReportSummary> = {}): ReportSummary {
  return {
    models: ['model-a'],
    dryRun: false,
    plannedTasks: 5,
    completeTasks: 5,
    answerableTasks: 4,
    trials: 3,
    seed: 'chart-seed',
    replicates: 1000,
    // Out of order on purpose: the chart draws habitat, browse, closed whatever the run's order.
    arms: [
      arm('closed', { correct: 5, wrong: 4, abstained: 2, limitOrError: 1 }),
      arm('habitat', { correct: 12 }),
      arm('browse', { correct: 8, wrong: 3, noSubmission: 1 }),
    ],
    contrast: null,
    ...overrides,
  };
}

function chart(input: ReportSummary): string {
  const result = renderChart(input);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

/** The character data of every `<text>` element, in document order. */
function texts(svg: string): string[] {
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1] ?? '');
}

const counts = fc.record({
  correct: fc.nat(500),
  wrong: fc.nat(500),
  abstained: fc.nat(500),
  noSubmission: fc.nat(50),
  limitOrError: fc.nat(50),
});

describe('barSegments', () => {
  it('splits the bar in hundredths of a pixel that add up to it exactly', () => {
    fc.assert(
      fc.property(counts, fc.integer({ min: 1, max: 2000 }), (given, width) => {
        const segments = barSegments(arm('browse', given), width);
        const total = segments.reduce((sum, segment) => sum + segment.width, 0);
        const answerable = Object.values(given).reduce((sum, count) => sum + count, 0);
        expect(total).toBe(answerable === 0 ? 0 : width * 100);
        let next = 0;
        for (const segment of segments) {
          expect(Number.isInteger(segment.width)).toBe(true);
          expect(segment.start).toBe(next);
          expect(segment.count).toBeGreaterThan(0);
          next += segment.width;
        }
      }),
    );
  });

  it('gives each kind its share, in the order correct, wrong, abstained, other', () => {
    const segments = barSegments(arm('closed', { correct: 25, wrong: 18, abstained: 5 }));
    expect(segments).toEqual([
      { kind: 'correct', count: 25, start: 0, width: 25_000 },
      { kind: 'wrong', count: 18, start: 25_000, width: 18_000 },
      { kind: 'abstained', count: 5, start: 43_000, width: 5_000 },
    ]);
    expect(BAR_WIDTH).toBe(480);
    const thirds = barSegments(arm('browse', { correct: 1, wrong: 1, limitOrError: 1 }), 100);
    expect(thirds.map((segment) => segment.width)).toEqual([3333, 3334, 3333]);
    expect(thirds.at(-1)?.kind).toBe('other');
  });

  it('counts no submission, limit and error together as the last segment', () => {
    const segments = barSegments(arm('browse', { correct: 2, noSubmission: 1, limitOrError: 1 }));
    expect(segments.map((segment) => [segment.kind, segment.count])).toEqual([
      ['correct', 2],
      ['other', 2],
    ]);
  });

  it('draws nothing for an arm with no answerable trial', () => {
    expect(barSegments(arm('habitat'))).toEqual([]);
  });
});

describe('labelFits', () => {
  it('prints a count only where the segment has room for it with padding', () => {
    // One digit needs 7.5px, two of padding 6px and 2px to spare: 21.5px. Two digits need 29px.
    expect(labelFits(5, 2_150)).toBe(true);
    expect(labelFits(5, 2_149)).toBe(false);
    expect(labelFits(48, 2_899)).toBe(false);
    expect(labelFits(48, 2_900)).toBe(true);
  });
});

describe('escapeXml', () => {
  it('escapes the five characters XML reserves', () => {
    expect(escapeXml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
    expect(escapeXml('plain-text 1.5')).toBe('plain-text 1.5');
  });
});

describe('renderChart', () => {
  it('draws the arms in the order habitat, browse, closed, with counts, cost and time', () => {
    const svg = chart(summary());
    const lines = texts(svg);
    expect(lines.filter((line) => /^(habitat|browse|closed)$/.test(line))).toEqual([
      'habitat',
      'browse',
      'closed',
    ]);
    expect(lines).toEqual(
      expect.arrayContaining([
        'Benchmark outcomes, model-a on 5 tasks',
        '3 trials per task and arm on the 4 answerable tasks, 12 per arm',
        '12 of 12 correct',
        '8 of 12 correct',
        '5 of 12 correct',
        'Cost per trial $0.0009, median time 4.3 s',
        CHART_FOOTNOTE,
      ]),
    );
    // Segment counts are printed inside the bars wide enough for them: a 40px segment holds "1".
    expect(lines).toEqual(expect.arrayContaining(['8', '3', '4', '2', '1']));
    expect(svg).toContain('<title>browse: 1 of 12 with no submission, limit or error</title>');
  });

  it('is a self-contained SVG 1.1 document with a title, a description and its own surface', () => {
    const svg = chart(summary());
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" version="1\.1" /);
    expect(svg).toMatch(/viewBox="0 0 760 \d+"/);
    expect(svg.endsWith('</svg>\n')).toBe(true);
    expect(svg).toContain('<title>Benchmark outcomes, model-a on 5 tasks</title>');
    expect(svg).toMatch(/<desc>[^<]*habitat \(index tools\): 12 of 12 correct, 0 wrong/);
    expect(svg).toMatch(/<rect x="0\.5" y="0\.5" [^>]*fill="#fcfcfb"/);
    for (const banned of ['<script', '<image', '<foreignObject', '@import', 'href', 'url(']) {
      expect(svg).not.toContain(banned);
    }
  });

  it('gives the same bytes for the same summary', () => {
    expect(chart(summary())).toBe(chart(summary()));
    expect(chart(summary())).not.toBe(chart(summary({ seed: 'other', trials: 4 })));
  });

  it('escapes every piece of text it is given', () => {
    const svg = chart(summary({ models: ['m<1>&"2"'] }));
    expect(svg).toContain(
      '<title>Benchmark outcomes, m&lt;1&gt;&amp;&quot;2&quot; on 5 tasks</title>',
    );
    expect(svg).not.toContain('m<1>');
    expect(svg).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });

  it('labels a dry run as one, with its cost as an estimate', () => {
    const svg = chart(summary({ dryRun: true, models: ['scripted'] }));
    const lines = texts(svg);
    expect(lines[0]).toBe('Dry run of the benchmark, scripted on 5 tasks');
    expect(lines).toContain(
      'Dry run with a scripted model: these numbers exercise the harness and say nothing about any model.',
    );
    expect(lines).toContain('Estimated cost per trial $0.0009, median time 4.3 s');
  });

  it('says how many tasks are complete when some are not, and draws only the arms that ran', () => {
    const svg = chart(summary({ completeTasks: 3, arms: [arm('browse', { correct: 1 })] }));
    expect(texts(svg)[0]).toBe('Benchmark outcomes, model-a on 3 of 5 tasks complete');
    expect(texts(svg)).not.toContain('habitat');
  });

  it('draws an empty track for an arm with no answerable trial', () => {
    const svg = chart(summary({ answerableTasks: 0, arms: [arm('habitat')] }));
    expect(texts(svg)).toContain('no answerable trial');
    expect(svg).not.toContain('fill="#2a78d6"><title>');
  });

  it('refuses a run with no records or no complete task, with a coded error', () => {
    const none = renderChart(null);
    expect(none.ok).toBe(false);
    expect(none.ok ? '' : none.error.code).toBe('E_BAD_INPUT');
    const empty = renderChart(summary({ completeTasks: 0 }));
    expect(empty.ok ? '' : empty.error.message).toBe(
      'E_BAD_INPUT: no task of the run has every arm and trial recorded, so there is no chart to draw.',
    );
  });
});
