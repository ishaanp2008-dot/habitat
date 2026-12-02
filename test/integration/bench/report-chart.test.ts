import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scratchDir } from '../../../src/cli/testing.ts';
import { repoRoot } from '../e2e/demo-snapshot.ts';
import { habitat } from './cli.ts';

// The chart in docs/img/benchmark.svg is the output of the --chart flag for the committed paid
// run. Drawing it again must give the committed bytes, and every figure it shows must be one the
// text report prints, so the picture can never say more than the report does.
const RUN = 'bench/results/dev-1-claude-sonnet-5-5';
const CHART = 'docs/img/benchmark.svg';

function unescape(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** The character data of every `<text>` element, in document order. */
function texts(svg: string): string[] {
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => unescape(match[1] ?? ''));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('the chart of the first paid run', () => {
  it('is the committed docs/img/benchmark.svg, byte for byte, and leaves the report unchanged', async () => {
    const dir = scratchDir('hab-chart-');
    try {
      const out = join(dir.path, 'benchmark.svg');
      const drawn = await habitat(['report', '--run', RUN, '--chart', out]);
      expect(drawn.code).toBe(0);
      expect(drawn.err).toBe(`habitat: wrote ${out}\n`);
      expect(drawn.out).toBe((await habitat(['report', '--run', RUN])).out);
      expect(readFileSync(out, 'utf8')).toBe(readFileSync(join(repoRoot, CHART), 'utf8'));
    } finally {
      dir.remove();
    }
  });

  it('shows only figures the text report prints', async () => {
    const report = (await habitat(['report', '--run', RUN])).out;
    const svg = readFileSync(join(repoRoot, CHART), 'utf8');
    const lines = texts(svg);
    expect(lines).toEqual(
      expect.arrayContaining([
        'Benchmark outcomes, claude-sonnet-5-5 on 18 tasks',
        '48 of 48 correct',
        '33 of 48 correct',
        '25 of 48 correct',
        'Cost per trial $0.0070, median time 5.5 s',
        'Cost per trial $0.0196, median time 6.9 s',
        'Cost per trial $0.0055, median time 3.9 s',
      ]),
    );
    // Every number in the chart's text, counts, dollars and seconds alike, is a number the report
    // prints as a whole token.
    const numbers = lines.flatMap((line) => line.match(/\$?\d+(?:\.\d+)?(?: s)?/g) ?? []);
    expect(numbers.length).toBeGreaterThan(20);
    for (const number of numbers) {
      expect(report).toMatch(new RegExp(`(?<![\\d.])${escapeRegExp(number)}(?![\\d.])`));
    }
    // The counts in each bar are the Correct, Wrong and Abstained cells of that arm's row.
    for (const arm of ['habitat', 'browse', 'closed']) {
      const row = report.split('\n').find((line) => line.startsWith(`| ${arm} |`)) ?? '';
      const cells = row.split(' | ');
      const [correct, wrong, abstained] = [cells[3], cells[4], cells[5]];
      const titles = [
        ...svg.matchAll(new RegExp(`<title>${arm}: (\\d+) of 48 (\\w+)</title>`, 'g')),
      ];
      const drawn = new Map(titles.map((match) => [match[2], match[1]]));
      expect({
        correct: drawn.get('correct'),
        wrong: drawn.get('wrong') ?? '0',
        abstained: drawn.get('abstained') ?? '0',
      }).toEqual({ correct, wrong, abstained });
    }
  });
});
