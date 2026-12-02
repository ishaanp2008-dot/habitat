import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { UsageTotals } from '../../../src/contracts/bench.ts';
import {
  loadPriceBook,
  picoToMicroUsd,
  pricesFor,
  responseCostPico,
} from '../../../src/agent/cost.ts';
import { parseRecords } from '../../../src/bench/records.ts';
import { splitCost } from '../../../src/bench/report-detail.ts';
import { repoRoot } from '../e2e/demo-snapshot.ts';
import { habitat } from './cli.ts';

// The first paid run, committed as it was written: bench/results/dev-1-claude-sonnet-5-5. The
// report of it is pinned here, so a change to the report that moves a printed figure, or a figure
// quoted in the documentation that the report does not print, fails.
const RUN = 'bench/results/dev-1-claude-sonnet-5-5';
const runDir = join(repoRoot, RUN);

function lines(text: string): string[] {
  return text.split('\n');
}

describe('the report of the first paid run', () => {
  it('prints the summary rows and contrasts, the same bytes every time', async () => {
    const first = await habitat(['report', '--run', RUN]);
    expect(first.err).toBe('');
    expect(first.code).toBe(0);
    expect(lines(first.out)).toEqual(
      expect.arrayContaining([
        'Model `claude-sonnet-5-5`. 18 of 18 tasks have every arm and trial recorded, and only ' +
          'those are counted; 3 trials per task and arm. Intervals are 95% percentile bootstrap ' +
          'intervals over tasks (10,000 replicates, seed `dev-1`) and are exploratory.',
        '| habitat | 54 | 100.0% (48 of 48; all tasks agree) | 48 | 0 | 0 | 0 | 0 | 6 of 6 | ' +
          '$0.0070 | 10,993 | 478 | 5.5 s / 7.2 s |',
        '| browse | 54 | 68.8% (47.9% to 87.5%) | 33 | 15 | 0 | 0 | 0 | 6 of 6 | $0.0196 | ' +
          '24,196 | 777 | 6.9 s / 40.8 s |',
        '| closed | 54 | 52.1% (29.2% to 75.0%) | 25 | 18 | 5 | 0 | 0 | 6 of 6 | $0.0055 | ' +
          '864 | 528 | 3.9 s / 10.8 s |',
        'Habitat minus browse accuracy: +31.3 points (95% CI +12.5 to +52.1) over 16 answerable ' +
          'tasks.',
        'Habitat minus closed accuracy: +47.9 points (95% CI +25.0 to +72.9) over 16 answerable ' +
          'tasks.',
        'Browse cost over Habitat cost: 2.79x (95% CI 1.41x to 5.25x) over 18 tasks.',
      ]),
    );
    expect(first.out).not.toContain('Dry run');
    expect(first.out).not.toContain('100.0% to 100.0%');
    expect(await habitat(['bench', 'report', '--run', RUN])).toEqual(first);
    const all = await habitat(['report']);
    expect(all.out).toContain(`## ${RUN}\n\n${first.out}`);
  });

  it('prints the detailed sections with their figures', async () => {
    const detailed = await habitat(['report', '--run', RUN, '--detail']);
    expect(detailed.code).toBe(0);
    expect(lines(detailed.out)).toEqual(
      expect.arrayContaining([
        '| lookup | lookup | 6 | 18 of 18 | 11 of 18 | 6 of 18 |',
        '| comparison | comparison | 4 | 12 of 12 | 8 of 12 | 6 of 12 |',
        '| point-in-time | point_in_time | 3 | 9 of 9 | 8 of 9 | 7 of 9 |',
        '| regulation | lookup | 3 | 9 of 9 | 6 of 9 | 6 of 9 |',
        '| unanswerable-future | unanswerable | 1 | 3 of 3 | 3 of 3 | 3 of 3 |',
        '| unanswerable-constructed | unanswerable | 1 | 3 of 3 | 3 of 3 | 3 of 3 |',
        'Answerable tasks the closed arm answered correctly in every trial: 8 of 16.',
        'Control for answers known from memory: the answerable tasks the closed arm did not ' +
          'answer correctly in a majority of its trials (at most 1 of 3) are 8 of 16. Correct ' +
          'trials on them: habitat 24 of 24, browse 9 of 24, closed 1 of 24. This sets aside the ' +
          'tasks this model answered from memory in this run; it does not show that the model ' +
          'could not answer the others from memory.',
        '| habitat | 39 | 21 | 39 | 21 |',
        '| browse | 39 | 12 | 27 | 5 |',
        '| closed | 34 | 2 | 19 | 2 |',
        '| habitat | habitat_facts | 104 | 1.93 |',
        '| browse | code_execution | 95 | 1.76 |',
        '| browse | web_search | 51 | 0.94 |',
        '| browse | web_fetch | 15 | 0.28 |',
        'Trials that called no tool other than submit_answer: habitat 0 of 54, browse 31 of 54, ' +
          'closed 54 of 54.',
        'Read from the last transcript of each counted trial: 162 of 162 trials have one.',
        '| habitat | habitat_facts | E_BAD_INPUT | 62 |',
        '| browse | web_fetch | url_not_in_prior_context | 11 |',
        '| browse | web_search | invalid_tool_input | 1 |',
        '| browse | www.ecfr.gov | 12 |',
        '| browse | www.sec.gov | 2 |',
        '| browse | data.sec.gov | 1 |',
        '| habitat | $0.3789 | $0.3789 | 0 | $0.0000 | 48 | $0.0069 |',
        '| browse | $1.0574 | $0.5574 | 50 | $0.5000 | 33 | $0.0295 |',
        '| closed | $0.2970 | $0.2970 | 0 | $0.0000 | 25 | $0.0114 |',
        '| all arms | $1.7333 | $1.2333 | 50 | $0.5000 | 106 | $0.0150 |',
      ]),
    );
    expect(await habitat(['report', '--run', RUN, '--detail'])).toEqual(detailed);
  });

  it('has recorded costs that are the price table applied to every response in the transcripts', () => {
    const records = parseRecords(readFileSync(join(runDir, 'records.jsonl'), 'utf8'));
    const book = loadPriceBook(join(repoRoot, 'bench/prices.json'));
    if (!book.ok) {
      throw new Error(book.error.message);
    }
    const model = pricesFor(book.value, 'claude-sonnet-5-5');
    if (!model.ok) {
      throw new Error(model.error.message);
    }
    const fee = book.value.webSearchPerThousandMicroUsd;
    const transcripts = readdirSync(join(runDir, 'transcripts'));
    expect(records).toHaveLength(162);
    for (const record of records) {
      const name = `${record.task}.${record.arm}.${String(record.trial)}.1.jsonl`;
      expect(transcripts).toContain(name);
      const usages = readFileSync(join(runDir, 'transcripts', name), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { kind: string; usage?: UsageTotals })
        .flatMap((event) => (event.kind === 'response' && event.usage ? [event.usage] : []));
      expect(usages).toHaveLength(record.requests);
      const noSearch = (usage: UsageTotals): UsageTotals => ({ ...usage, webSearchRequests: 0 });
      const exact = (strip: boolean): bigint =>
        usages.reduce(
          (sum, usage) => sum + responseCostPico(strip ? noSearch(usage) : usage, model.value, fee),
          0n,
        );
      // A trial's recorded cost is the exact cost of its responses, rounded up once.
      expect(picoToMicroUsd(exact(false))).toBe(record.costMicroUsd);
      const searches = usages.reduce((sum, usage) => sum + usage.webSearchRequests, 0);
      expect(searches).toBe(record.usage.webSearchRequests);
      // The report's split: search fees from the count, token cost the rest of the recorded cost.
      const split = splitCost(record.costMicroUsd, searches, fee);
      expect(split.fees).toBe(BigInt(searches) * BigInt(fee));
      expect(split.tokens).toBe(BigInt(picoToMicroUsd(exact(true))) * 1000n);
    }
    const recorded = records.reduce((sum, record) => sum + record.costMicroUsd, 0);
    expect(recorded).toBe(1_733_287);
    // The ledger rounds each response up as it is settled, so it can only be the larger, by at
    // most a micro-dollar a response.
    const ledger = readFileSync(join(runDir, 'spend.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { microUsd: number }).microUsd);
    const responses = records.reduce((sum, record) => sum + record.requests, 0);
    expect(ledger).toHaveLength(responses);
    const spent = ledger.reduce((sum, microUsd) => sum + microUsd, 0);
    expect(spent).toBe(1_733_346);
    expect(spent - recorded).toBeLessThanOrEqual(responses);
  });
});
