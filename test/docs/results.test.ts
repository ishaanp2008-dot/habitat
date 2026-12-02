import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { promptTokens } from '../../src/agent/model.ts';
import { formatMicroUsd } from '../../src/bench/format.ts';
import { formatCount } from '../../src/bench/measure/common.ts';
import { parseRecords } from '../../src/bench/records.ts';
import { reportRun } from '../../src/cli/report.ts';
import { memoryIo } from '../../src/cli/testing.ts';
import type { ArmName } from '../../src/contracts/bench.ts';
import {
  DOC_FILES,
  numbersIn,
  oneLine,
  prose,
  quotedBlocks,
  readRepoFile,
  repoRoot,
  section,
  tableRows,
  withoutQuotedBlocks,
} from './markdown.ts';

// The benchmark results the documents quote, against the run folder committed in bench/results.
// The report is rendered here from that folder with the function `habitat report` prints with, so
// a block quoted in a document must be what the command prints for the committed records, and a
// number in the prose around it must be one the report or the folder gives.

const RUN = 'bench/results/dev-1-claude-sonnet-5-5';

function rendered(detail: boolean): string {
  const block = reportRun(memoryIo(repoRoot), join(repoRoot, RUN), { detail });
  if (!block.ok) {
    throw new Error(block.error.message);
  }
  return block.value;
}

const report = rendered(false);
const detailed = rendered(true);

const readme = readRepoFile('README.md');
const benchmark = readRepoFile('docs/BENCHMARK.md');
// The first screen of the README: the opening description, the headline result with its chart and
// its caution, and "The problem", so everything above the section "Try it".
const FIRST_SCREEN_END = '\n## Try it\n';
const firstScreen = readme.split(FIRST_SCREEN_END)[0] ?? '';
/** The chart of the run, which `habitat report --chart` writes and the README shows. */
const CHART = 'docs/img/benchmark.svg';
const readmeResults = section(readme, 'Benchmark results');
const status = section(benchmark, '1. Status');
const dryRun = section(benchmark, '12. The dry run');
const benchmarkResults = section(benchmark, '14. Results of the first paid run');

interface RunConfig {
  readonly model: string;
  readonly arms: readonly ArmName[];
  readonly trials: number;
  readonly taskFile: string;
  readonly snapshot: string;
  readonly capMicroUsd: number;
}

interface TaskFile {
  readonly tasks: readonly {
    readonly id: string;
    readonly question: string;
    readonly gold: { readonly kind: string; readonly value?: unknown };
  }[];
}

const config = JSON.parse(readRepoFile(`${RUN}/run.json`)) as RunConfig;
const { tasks } = JSON.parse(readRepoFile(config.taskFile)) as TaskFile;
const records = parseRecords(readRepoFile(`${RUN}/records.jsonl`));
const ledger = readRepoFile(`${RUN}/spend.jsonl`)
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => (JSON.parse(line) as { microUsd: number }).microUsd);

const sum = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0);
const ofArm = (arm: ArmName): typeof records => records.filter((record) => record.arm === arm);
const requests = (arm: ArmName): number => sum(ofArm(arm).map((record) => record.requests));
const recordedMicroUsd = sum(records.map((record) => record.costMicroUsd));
const dollars = (microUsd: number, digits: number): string =>
  formatMicroUsd(BigInt(microUsd), digits);
const habitatCacheReads = sum(ofArm('habitat').map((record) => record.usage.cacheReadTokens));
const habitatPrompt = sum(ofArm('habitat').map((record) => promptTokens(record.usage)));

interface TranscriptEvent {
  readonly kind: string;
  readonly task?: string;
  readonly trial?: number;
  readonly name?: string;
  readonly isError?: boolean;
  readonly text?: string;
  readonly input?: { readonly known?: unknown; readonly [field: string]: unknown };
}

/** The transcript of one habitat-arm trial: its task, its trial number and its events in order. */
interface HabitatTranscript {
  readonly task: string;
  readonly trial: number;
  readonly events: readonly TranscriptEvent[];
}

function habitatTranscripts(): HabitatTranscript[] {
  return readdirSync(join(repoRoot, RUN, 'transcripts'))
    .filter((name) => name.includes('.habitat.'))
    .sort()
    .map((name) => {
      const events = readRepoFile(`${RUN}/transcripts/${name}`)
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as TranscriptEvent);
      const start = events.find((event) => event.kind === 'start');
      return { task: start?.task ?? '', trial: start?.trial ?? 0, events };
    });
}

function habitatTranscriptEvents(): TranscriptEvent[] {
  return habitatTranscripts().flatMap((transcript) => transcript.events);
}

/** A tool call and the result that answered it. */
interface AnsweredCall {
  readonly call: TranscriptEvent;
  readonly result: TranscriptEvent | undefined;
}

function answeredCalls(events: readonly TranscriptEvent[]): AnsweredCall[] {
  return events.flatMap((event, i) =>
    event.kind === 'tool_call'
      ? [{ call: event, result: events.slice(i + 1).find((next) => next.kind === 'tool_result') }]
      : [],
  );
}

// The habitat trials whose calls were refused, as the documents describe them: what the first call
// sent, how many refusals each trial had, and how each trial ended.
const refusedTrials = habitatTranscripts().filter((transcript) =>
  transcript.events.some((event) => event.kind === 'tool_result' && event.isError === true),
);
const refusalsIn = (transcript: HabitatTranscript): number =>
  transcript.events.filter((event) => event.kind === 'tool_result' && event.isError === true)
    .length;
const outcomeOf = (transcript: HabitatTranscript): string | undefined =>
  ofArm('habitat').find(
    (record) => record.task === transcript.task && record.trial === transcript.trial,
  )?.outcome;
const refusedCorrect = refusedTrials.filter((t) => outcomeOf(t) === 'correct');
const refusedAbstained = refusedTrials.filter((t) => outcomeOf(t) === 'abstained');
const refusedTwice = refusedTrials.filter((t) => refusalsIn(t) === 2);
const refusedThrice = refusedTrials.filter((t) => refusalsIn(t) === 3);
const refusalNumbers = [
  refusedTrials.length,
  ofArm('habitat').length,
  refusedCorrect.length,
  refusedAbstained.length,
  refusedTwice.length,
  refusedThrice.length,
].map(String);

// The browse arm's results by the companies a question names. A fact question names each company
// with its CIK, written after the company's name; a regulation question names none.
const answerableTasks = tasks.filter((task) => task.gold.kind !== 'not_found');
const companyNames = new Map<string, string>();
const tasksByCompanies = new Map<string, Set<string>>();
for (const task of answerableTasks) {
  const named = [...task.question.matchAll(/([A-Z][\w.]*(?: [A-Z][\w.]*)*) \(CIK (\d+)/g)];
  for (const [, name = '', cik = ''] of named) {
    companyNames.set(cik, name);
  }
  const key = [...new Set(named.map((match) => match[2]))].sort().join('+');
  tasksByCompanies.set(key, (tasksByCompanies.get(key) ?? new Set()).add(task.id));
}
const cikOf = (word: string): string =>
  [...companyNames].find(([, name]) => name.toLowerCase().startsWith(word.toLowerCase()))?.[0] ??
  'none';
const apple = tasksByCompanies.get(cikOf('Apple')) ?? new Set<string>();
const tootsie = tasksByCompanies.get(cikOf('Tootsie Roll')) ?? new Set<string>();
const both =
  tasksByCompanies.get([cikOf('Apple'), cikOf('Tootsie Roll')].sort().join('+')) ??
  new Set<string>();
const noCompany = tasksByCompanies.get('') ?? new Set<string>();
const browseOn = (among: ReadonlySet<string>): typeof records =>
  ofArm('browse').filter((record) => among.has(record.task));
const browseCorrect = (among: ReadonlySet<string>): number =>
  browseOn(among).filter((record) => record.outcome === 'correct').length;
const browseOf = (among: ReadonlySet<string>): string =>
  `${String(browseCorrect(among))} of ${String(among.size * config.trials)}`;
const factTasks = new Set([...apple, ...tootsie, ...both]);
const browseWrongFacts = browseOn(factTasks).filter((record) => record.outcome === 'wrong');
const browseWrongCited = browseWrongFacts.filter((record) => record.citationMatch);
const browseMissesElsewhere = browseOn(noCompany).filter((record) => record.outcome !== 'correct');
const byCompanyNumbers = [
  apple.size,
  tootsie.size,
  browseCorrect(apple),
  browseCorrect(tootsie),
  browseCorrect(both),
  apple.size * config.trials,
  tootsie.size * config.trials,
  both.size * config.trials,
  browseWrongFacts.length,
  browseWrongCited.length,
  browseMissesElsewhere.length,
].map(String);

// The numbers a section states in its own words. Left out, because other tests hold them: the
// quoted blocks (compared byte for byte), dates, the short snapshot id, references to numbered
// sections, and the numbers of a numbered list.
function statedNumbers(text: string): string[] {
  const plain = prose(withoutQuotedBlocks(text))
    .replace(/^\s*\d+\. /gm, ' ')
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\b[0-9a-f]{12}\b/g, ' ')
    .replace(/\b[Ss]ections? \d+(?:(?:, | and )\d+)*/g, ' ');
  return numbersIn(plain);
}

describe('the run folder the documents report', () => {
  it('is the run the documents say it is', () => {
    expect(config.model).toBe('claude-sonnet-5-5');
    expect(config.taskFile).toBe('bench/tasks/dev.json');
    expect(config.arms).toEqual(['habitat', 'browse', 'closed']);
    expect(tasks).toHaveLength(18);
    expect(records).toHaveLength(tasks.length * config.arms.length * config.trials);
    const trials = String(records.length);
    const cap = dollars(config.capMicroUsd, 2);
    const cost = dollars(recordedMicroUsd, 4);
    expect(oneLine(readmeResults)).toContain(
      `${trials} trials, under a spending cap of ${cap}, and its records add up to ${cost}`,
    );
    expect(oneLine(benchmarkResults)).toContain(`${trials} trials, under a cap of ${cap}`);
    expect(oneLine(benchmarkResults)).toContain(`snapshot ${config.snapshot.slice(0, 12)}`);
    for (const text of [firstScreen, readmeResults, status, benchmarkResults]) {
      expect(text).toContain(`\`${config.model}\``);
    }
  });

  it('holds the requests, cache reads and totals BENCHMARK section 14 states', () => {
    const text = oneLine(benchmarkResults);
    const habitat = ofArm('habitat').length;
    expect(requests('browse')).toBe(ofArm('browse').length);
    expect(requests('closed')).toBe(ofArm('closed').length);
    expect(text).toContain(`one request per trial, ${String(requests('browse'))} in all`);
    expect(text).toContain(
      `made ${String(requests('habitat'))} requests in its ${String(habitat)} trials`,
    );
    expect(text).toContain(
      `the model made ${String(requests('habitat'))} in ${String(habitat)} trials`,
    );
    expect(text).toContain(
      `${formatCount(habitatCacheReads)} of the arm's ${formatCount(habitatPrompt)} prompt ` +
        'tokens were cache reads',
    );
    const prices = JSON.parse(readRepoFile('bench/prices.json')) as {
      models: { model: string; input: number; cacheRead: number }[];
    };
    const model = prices.models.find((entry) => entry.model === config.model);
    expect((model?.input ?? 0) / (model?.cacheRead ?? 1)).toBe(20);
    expect(text).toContain('prices at a twentieth of that rate');
    expect(text).toContain(
      `The records add up to ${formatCount(recordedMicroUsd)} micro-dollars. The ledger ` +
        `\`spend.jsonl\` adds up to ${formatCount(sum(ledger))}, because it rounds each of its ` +
        `${String(ledger.length)} responses up`,
    );
  });

  it('holds the outcomes the README and BENCHMARK state in their own words', () => {
    const answerable = new Set(
      tasks.filter((task) => task.gold.kind !== 'not_found').map((task) => task.id),
    );
    const count = (
      arm: ArmName,
      outcome: string,
      among: ReadonlySet<string> = answerable,
    ): number =>
      ofArm(arm).filter((record) => among.has(record.task) && record.outcome === outcome).length;
    const trials = (among: ReadonlySet<string>): number => among.size * config.trials;
    const of = (arm: ArmName, among: ReadonlySet<string>): string =>
      `${String(count(arm, 'correct', among))} of ${String(trials(among))}`;

    const reading = oneLine(readmeResults);
    expect(reading).toContain(`right in every answerable trial**, ${of('habitat', answerable)}`);
    expect(reading).toContain(
      `right in ${of('browse', answerable)} and gave a wrong answer in the other ` +
        `${String(count('browse', 'wrong'))}.`,
    );
    expect(count('browse', 'abstained')).toBe(0);
    expect(reading).toContain(
      `right in ${String(count('closed', 'correct'))}, wrong in ` +
        `${String(count('closed', 'wrong'))} and answered \`not_found\` in ` +
        `${String(count('closed', 'abstained'))}.`,
    );
    expect(oneLine(status)).toContain(
      `right in ${of('habitat', answerable)} trials with the index, in ` +
        `${of('browse', answerable)} with web search and fetch, and in ` +
        `${of('closed', answerable)} with no tools`,
    );

    // The closed arm has no tool, so what it gets right it knew.
    const closedCorrect = (task: string): number => count('closed', 'correct', new Set([task]));
    const remembered = [...answerable].filter((task) => closedCorrect(task) === config.trials);
    const known = `${String(remembered.length)} of the ${String(answerable.size)}`;
    expect(oneLine(firstScreen)).toContain(`${known} answerable tasks correctly in every trial`);
    expect(reading).toContain(`The closed arm answered ${known} correctly in every trial`);
    expect(oneLine(status)).toContain(`answered ${known} correctly in every trial`);
    const rest = new Set([...answerable].filter((task) => closedCorrect(task) * 2 < config.trials));
    expect(reading).toContain(
      `On the ${String(rest.size)} answerable tasks the closed arm got right in at most 1 of 3 ` +
        `trials, the counts of correct trials are habitat ${of('habitat', rest)}, browse ` +
        `${of('browse', rest)} and closed ${of('closed', rest)}.`,
    );

    const browse = ofArm('browse');
    const noTool = browse.filter((record) =>
      record.toolCalls.every(([name]) => name === 'submit_answer'),
    );
    const idle = `${String(noTool.length)} of its ${String(browse.length)} trials`;
    expect(reading).toContain(`In ${idle} it called no tool but`);

    // What the browse arm fetched and searched, from the rows the detailed report prints.
    const rows = tableRows(detailed);
    const cell = (prefix: readonly string[]): string =>
      rows.find((row) => prefix.every((value, i) => row[i] === value))?.[prefix.length] ?? 'none';
    const fetches = cell(['browse', 'web_fetch']);
    const refusedFetches = cell(['browse', 'web_fetch', 'url_not_in_prior_context']);
    expect(reading).toContain(
      `It made ${fetches} fetch attempts in all, and ${refusedFetches} of them came back with`,
    );
    const threats = oneLine(section(benchmark, '10. Threats to validity'));
    expect(threats).toContain(`answered ${known} answerable tasks correctly in every trial`);
    expect(threats).toContain(
      `in ${idle}, and ${refusedFetches} of its ${fetches} fetch attempts came back with`,
    );
    expect(oneLine(benchmarkResults)).toContain(
      `Of its ${fetches} fetch attempts, ${cell(['browse', 'www.ecfr.gov'])} named ` +
        `\`www.ecfr.gov\` and ${refusedFetches} came back with \`url_not_in_prior_context\`; ` +
        `${cell(['browse', 'web_search'])} searches were called and ` +
        `${String(sum(browse.map((record) => record.usage.webSearchRequests)))} were billed`,
    );

    for (const text of [section(readme, 'Limits'), readRepoFile('docs/LIMITS.md')]) {
      expect(oneLine(text)).toContain(`one run on ${String(tasks.length)} generated tasks`);
    }
    expect(oneLine(readRepoFile('DESIGN.md'))).toContain(
      `right in every trial on ${known} answerable tasks`,
    );
  });

  it('holds where the browse arm missed, by company, as both documents state it', () => {
    // Two companies alone, one task about both, and the regulation tasks, which name none.
    expect(tasksByCompanies.size).toBe(4);
    expect(both.size).toBe(1);
    expect([...noCompany].every((task) => task.startsWith('regulation-'))).toBe(true);
    const sentence =
      `on the ${String(apple.size)} answerable tasks about Apple alone the browse arm was right ` +
      `in ${browseOf(apple)} trials, on the ${String(tootsie.size)} about Tootsie Roll alone in ` +
      `${browseOf(tootsie)}, and on the one about both in ${browseOf(both)}`;
    expect(oneLine(readmeResults)).toContain(sentence);
    expect(oneLine(benchmarkResults)).toContain(sentence);

    // "Most of the gap is in one company": the habitat arm was right in every answerable trial, so
    // the gap is the browse arm's misses, and most of them are on tasks that name Tootsie Roll.
    const answerable = new Set(answerableTasks.map((task) => task.id));
    const misses = browseOn(answerable).filter((record) => record.outcome !== 'correct');
    expect(misses.every((record) => record.outcome === 'wrong')).toBe(true);
    const habitatMisses = ofArm('habitat').filter(
      (record) => answerable.has(record.task) && record.outcome !== 'correct',
    );
    expect(habitatMisses).toHaveLength(0);
    const tootsieMisses = misses.filter(
      (record) => tootsie.has(record.task) || both.has(record.task),
    );
    expect(tootsieMisses.length * 2).toBeGreaterThan(misses.length);
    const gap = 'Most of the gap between the habitat and browse arms is in one company';
    expect(oneLine(readmeResults)).toContain(gap);
    expect(oneLine(benchmarkResults)).toContain(gap);

    // The rest of the misses are every trial of one regulation task.
    const elsewhere = new Set(browseMissesElsewhere.map((record) => record.task));
    expect(elsewhere.size).toBe(1);
    expect(browseMissesElsewhere).toHaveLength(config.trials);
    expect(tootsieMisses.length + (apple.size * config.trials - browseCorrect(apple))).toBe(
      misses.length - browseMissesElsewhere.length,
    );
    expect(oneLine(benchmarkResults)).toContain(
      `the other ${String(browseMissesElsewhere.length)} of its ${String(misses.length)} wrong ` +
        `answers are the ${String(config.trials)} trials of \`${[...elsewhere].join('')}\``,
    );
    expect(oneLine(benchmarkResults)).toContain(
      `Of its ${String(browseWrongFacts.length)} wrong answers on SEC fact tasks, ` +
        `${String(browseWrongCited.length)} cite a filing the gold was read from and give ` +
        'another value',
    );
  });

  it('holds the refused habitat_facts calls as BENCHMARK section 14 describes them', () => {
    const events = habitatTranscriptEvents();
    const refused = events.filter((event) => event.kind === 'tool_result' && event.isError);
    expect([...new Set(refused.map((event) => event.text))]).toEqual([
      'E_BAD_INPUT: habitat_facts: known: expected latest, as_reported or a calendar date ' +
        'YYYY-MM-DD',
    ]);
    const calls = events.filter(
      (event) => event.kind === 'tool_call' && event.name === 'habitat_facts',
    );
    // The argument held its own quotation marks: "\"latest\"" where "latest" was meant.
    const quoted = calls.filter(
      (event) => typeof event.input?.known === 'string' && /^".*"$/.test(event.input.known),
    );
    expect(quoted).toHaveLength(refused.length);
    const counts =
      `${String(refused.length)} of its ${String(calls.length)} \`habitat_facts\` calls were ` +
      'refused with `E_BAD_INPUT`';
    expect(oneLine(benchmarkResults)).toContain(`${counts}, every one with the same message`);
    expect(oneLine(readmeResults)).toContain(counts);
  });

  it('holds what the model sent, what the server answered and what the model did next', () => {
    const [message = ''] = new Set(
      habitatTranscriptEvents()
        .filter((event) => event.kind === 'tool_result' && event.isError === true)
        .map((event) => event.text),
    );
    const quoted = (value: string): string => `"${value}"`;
    const cutoffs = new Set<string>();
    for (const transcript of refusedTrials) {
      const where = `${transcript.task} trial ${String(transcript.trial)}`;
      const question = tasks.find((task) => task.id === transcript.task)?.question ?? '';
      const cutoff = /on or before (\d{4}-\d{2}-\d{2})/.exec(question)?.[1] ?? 'none';
      cutoffs.add(cutoff);
      const calls = answeredCalls(transcript.events);
      // The first call of the trial is refused, and it sent the question's cutoff date quoted.
      const [first] = calls;
      expect(first?.call.name, where).toBe('habitat_facts');
      expect(first?.result?.isError, where).toBe(true);
      expect(first?.call.input?.known, where).toBe(quoted(cutoff));
      // Then the same call, with nothing but `known` changed, until `known` is left out and the
      // call is answered.
      const facts = calls.filter((entry) => entry.call.name === 'habitat_facts');
      const accepted = facts.findIndex((entry) => entry.result?.isError !== true);
      expect(accepted, where).toBe(refusalsIn(transcript));
      const others = (input: TranscriptEvent['input']): Record<string, unknown> =>
        Object.fromEntries(Object.entries(input ?? {}).filter(([field]) => field !== 'known'));
      for (const [i, entry] of facts.slice(0, accepted + 1).entries()) {
        const known = entry.call.input?.known;
        expect(others(entry.call.input), where).toEqual(others(first?.call.input));
        if (i < accepted) {
          expect([quoted(cutoff), quoted('latest')], where).toContain(known);
          expect(entry.result?.text, where).toBe(message);
        } else {
          expect(known, where).toBeUndefined();
        }
      }
      expect([2, 3], where).toContain(refusalsIn(transcript));
    }
    // One cutoff date, which the documents quote as the JSON of the string the model sent.
    expect(cutoffs.size).toBe(1);
    const [cutoff = ''] = cutoffs;
    const sentDate = `\`${JSON.stringify(quoted(cutoff))}\``;
    const sentLatest = `\`${JSON.stringify(quoted('latest'))}\``;

    // Every trial ended right: correct where there is an answer, not_found where there is none.
    expect(refusedCorrect.length + refusedAbstained.length).toBe(refusedTrials.length);
    expect(refusedTwice.length + refusedThrice.length).toBe(refusedTrials.length);
    for (const transcript of refusedAbstained) {
      const gold = tasks.find((task) => task.id === transcript.task)?.gold.kind;
      expect(gold, transcript.task).toBe('not_found');
    }

    const [trials, all, correct, abstained, twice, thrice] = refusalNumbers;
    const ending = (among: string): string =>
      `Of ${among} trials, ${String(correct)} ended correct and the other ${String(abstained)}, ` +
      'on the unanswerable tasks, with `not_found`, the correct outcome there.';
    const answered = 'which the server read as `latest` and answered.';
    const readmeText = oneLine(readmeResults);
    expect(readmeText).toContain(
      `In ${String(trials)} of its ${String(all)} trials the first call set \`known\` to the ` +
        `question's cutoff date with quotation marks inside the string (${sentDate} in JSON), ` +
        `and the server answered \`${message}\`.`,
    );
    expect(readmeText).toContain(`the same date, or ${sentLatest}`);
    expect(readmeText).toContain(answered);
    expect(readmeText).toContain(ending(`those ${String(trials)}`));
    const benchmarkText = oneLine(benchmarkResults);
    expect(benchmarkText).toContain(
      `In ${String(trials)} of the ${String(all)} trials the model's first call set \`known\` to ` +
        `the cutoff date its question names, with quotation marks inside the string ` +
        `(${sentDate} in JSON). The server answered \`${message}\`.`,
    );
    expect(benchmarkText).toContain(`the same date, or ${sentLatest}`);
    expect(benchmarkText).toContain(answered);
    expect(benchmarkText).toContain(
      `So ${String(twice)} of those trials were refused twice and ${String(thrice)} three times.`,
    );
    expect(benchmarkText).toContain(ending(`the ${String(trials)}`));
  });
});

describe('the report blocks the documents quote', () => {
  it('README: the default block, byte for byte', () => {
    expect(quotedBlocks(readmeResults)).toEqual([report]);
    expect(readmeResults).toContain(`\`npm run habitat -- report --run ${RUN}\``);
  });

  it('BENCHMARK: the whole detailed report, byte for byte', () => {
    const blocks = quotedBlocks(benchmarkResults);
    expect(blocks).toEqual([detailed]);
    expect(oneLine(benchmarkResults)).toContain(
      `\`npm run habitat -- report --run ${RUN} --detail\``,
    );
    expect(detailed.startsWith(report)).toBe(true);
    // The README sends its reader here for the detailed sections, which the block holds whole
    // because it is the whole report: by task, tool calls, cost and citations among them.
    const headings = blocks[0]?.match(/^### .+$/gm) ?? [];
    for (const heading of ['Outcomes by task', 'Tool calls', 'Cost', 'Citations']) {
      expect(headings, `BENCHMARK section 14 lacks "${heading}"`).toContain(`### ${heading}`);
    }
    expect(oneLine(readmeResults)).toContain(
      'With `--detail` the same command adds outcomes by kind and by task, citations, tool ' +
        'calls, tool errors and a cost split. Section 14 of ' +
        '[docs/BENCHMARK.md](docs/BENCHMARK.md) quotes that whole report',
    );
    // Nothing else in any document is quoted this way, so nothing quoted escapes these tests.
    expect(quotedBlocks(readme)).toHaveLength(1);
    expect(quotedBlocks(benchmark)).toHaveLength(1);
    for (const path of DOC_FILES) {
      if (path !== 'README.md' && path !== 'docs/BENCHMARK.md') {
        expect(quotedBlocks(readRepoFile(path)), path).toHaveLength(0);
      }
    }
  });

  it('README: the headline table is six columns of the report table', () => {
    const [printedHeader = [], ...printedRows] = tableRows(report);
    const [header = [], ...rows] = tableRows(firstScreen);
    expect(header).toEqual([
      'Arm',
      'Accuracy (95% CI)',
      'Correct',
      'Wrong',
      'Abstained',
      'Cost per trial',
    ]);
    const columns = header.map((name) => printedHeader.indexOf(name));
    expect(columns).not.toContain(-1);
    expect(rows).toEqual(printedRows.map((row) => columns.map((column) => row[column])));
    expect(firstScreen).toContain(`\`npm run habitat -- report --run ${RUN}\``);
  });

  it('README: the chart above the table, described by the counts the records give', () => {
    const answerable = new Set(answerableTasks.map((task) => task.id));
    const count = (arm: ArmName, outcome: string): string =>
      String(
        ofArm(arm).filter((record) => answerable.has(record.task) && record.outcome === outcome)
          .length,
      );
    // The browse arm never abstained on an answerable task, so its bar has two parts.
    expect(count('habitat', 'wrong')).toBe('0');
    expect(count('habitat', 'abstained')).toBe('0');
    expect(count('browse', 'abstained')).toBe('0');
    const image =
      '![Stacked bars of the outcomes of the ' +
      `${String(answerable.size * config.trials)} answerable trials of each arm: ` +
      `${count('habitat', 'correct')} correct with the index; ${count('browse', 'correct')} ` +
      `correct and ${count('browse', 'wrong')} wrong with web search and fetch; ` +
      `${count('closed', 'correct')} correct, ${count('closed', 'wrong')} wrong and ` +
      `${count('closed', 'abstained')} abstained with no tools.](${CHART})`;
    expect(firstScreen).toContain(image);
    expect(firstScreen.indexOf(image)).toBeLessThan(firstScreen.indexOf('| Arm '));
    // The command that writes it is the report command on the committed run folder.
    const first = oneLine(firstScreen);
    expect(first).toContain(`\`npm run habitat -- report --run ${RUN}\` prints from the committed`);
    expect(first).toContain(`the same command with \`--chart ${CHART}\` draws the chart above.`);
  });
});

describe('the prose around the results', () => {
  // The test run made before the paid run was stopped by hand and its folder is not committed, so
  // its two figures are the only ones here that no record gives. The documents say so.
  const unrecorded = ['28', '0.3189'];

  const fromRecords = [
    String(records.length),
    dollars(config.capMicroUsd, 2).replace('$', ''),
    String(requests('habitat')),
    formatCount(habitatCacheReads),
    formatCount(habitatPrompt),
    formatCount(recordedMicroUsd),
    formatCount(sum(ledger)),
    String(ledger.length),
    ...byCompanyNumbers,
    ...refusalNumbers,
  ];
  // Section 12 quotes the dry-run estimate, which examples.test.ts holds to the command's output.
  const allowed = new Set([
    ...numbersIn(detailed),
    ...fromRecords,
    ...numbersIn(dryRun),
    ...unrecorded,
  ]);

  it('states no number that the report, the run folder or the estimate does not give', () => {
    const texts = { firstScreen, readmeResults, status, benchmarkResults };
    for (const [name, text] of Object.entries(texts)) {
      const stated = statedNumbers(text);
      expect(stated.length, name).toBeGreaterThan(4);
      for (const number of stated) {
        expect(allowed, `"${number}" in ${name} is in no record`).toContain(number);
      }
    }
  });

  it('names the unrecorded test run where it states its figures, and nowhere else', () => {
    for (const text of [readmeResults, benchmarkResults]) {
      expect(oneLine(text)).toContain('stopped by hand after 28 trials and $0.3189');
      expect(oneLine(text)).toContain(
        'the only ones in this section that no committed record gives',
      );
    }
    // The date of the run is in no record either, and BENCHMARK says so where it states it.
    expect(oneLine(benchmarkResults)).toContain(
      'on 2026-12-01 local time (2026-12-02 UTC). The run folder is committed unedited in ' +
        `\`${RUN}\`. No committed record holds that date`,
    );
    expect(oneLine(benchmarkResults)).toContain('those two figures and the date above are');
    for (const text of [firstScreen, status]) {
      for (const number of unrecorded) {
        expect(numbersIn(text)).not.toContain(number);
      }
    }
  });

  it('puts the caution beside the headline, and keeps the two documents consistent', () => {
    const first = oneLine(firstScreen);
    expect(first).toContain(
      'The tasks are generated from the index, so the index is right on them by construction: ' +
        'that row shows that the model used the index correctly in every trial, and the other ' +
        'rows show what the same model did on the same questions with web search and with no ' +
        'tools.',
    );
    expect(first).toContain(
      `The set is small: ${String(tasks.length)} tasks about two companies and one regulation ` +
        'section, one model, and intervals that are exploratory.',
    );
    expect(first).toContain(
      `counted over the trials on the ${String(answerableTasks.length)} answerable tasks`,
    );
    // Why the intervals are exploratory is said once, with the report they belong to.
    expect(oneLine(readmeResults)).toContain(
      'The intervals are exploratory: they resample tasks as if the tasks were independent',
    );
    // The caution comes before anything else is said: the headline, then it, then the problem.
    expect(firstScreen.indexOf('by construction')).toBeLessThan(
      firstScreen.indexOf('\n## The problem\n'),
    );
    expect(readme).toContain(FIRST_SCREEN_END);
    // The README quotes the default report and the main cautions; BENCHMARK quotes all of both.
    expect(first).toContain(
      '[Benchmark results](#benchmark-results) has the full report and its cautions.',
    );
    expect(oneLine(readmeResults)).toContain(
      '[docs/BENCHMARK.md](docs/BENCHMARK.md) quotes that whole report, beside the protocol and ' +
        'every threat to validity.',
    );
    expect(oneLine(readmeResults)).toContain('The index is right on these tasks by construction.');
    expect(oneLine(status)).toContain('The index is right on those tasks by construction');
    expect(oneLine(section(benchmark, '6. Gold, and how far its independence goes'))).toContain(
      'the index is right on generated tasks by construction',
    );
    expect(oneLine(status)).toContain(
      '**Built, and run once against a paid model: `claude-sonnet-5-5` on the committed ' +
        'development set.**',
    );
  });

  it('BENCHMARK: the table of the estimate beside the recorded cost', () => {
    const estimated = new Map(tableRows(dryRun).map((row) => [row[0], row.at(-1)]));
    estimated.set('all arms', /^Estimated total: (\$[\d.]+)\.$/m.exec(dryRun)?.[1]);
    const cost = tableRows(detailed).filter(
      (row) => row.length === 7 && row[1]?.startsWith('$') === true,
    );
    expect(cost.map((row) => row[0])).toEqual([...config.arms, 'all arms']);
    expect(tableRows(withoutQuotedBlocks(benchmarkResults))).toEqual([
      ['Arm', 'Dry-run estimate', 'Recorded cost'],
      ...cost.map((row) => [row[0], estimated.get(row[0]), row[1]]),
    ]);
  });
});

describe('the task set as the documents describe it', () => {
  const answerable = tasks.filter((task) => task.gold.kind !== 'not_found');
  const unanswerable = tasks.filter((task) => task.gold.kind === 'not_found');
  const regulation = answerable.filter((task) => task.id.startsWith('regulation-'));
  const facts = answerable.filter((task) => !task.id.startsWith('regulation-'));

  it('is 18 tasks about two companies and one regulation section', () => {
    const companies = new Set(
      facts.flatMap((task) => [...task.question.matchAll(/\(CIK (\d+)/g)].map((match) => match[1])),
    );
    const sections = new Set(
      regulation.flatMap((task) => task.question.match(/\d+ CFR \d+\.\d+/g) ?? []),
    );
    expect([answerable.length, unanswerable.length]).toEqual([16, 2]);
    expect([companies.size, sections.size]).toEqual([2, 1]);
    for (const text of [readmeResults, status]) {
      expect(oneLine(text)).toMatch(
        /18 (generated )?tasks about two companies and one regulation section/,
      );
    }
    expect(regulation.filter((task) => task.gold.kind === 'text')).toHaveLength(2);
    expect(oneLine(benchmark)).toContain('Two of the three in the committed set are answered yes');
    // The third's gold is the day the question names: the version in force then began that day.
    const dated = regulation.filter((task) => task.gold.kind === 'date');
    expect(dated).toHaveLength(1);
    const asked = /in force on (\d{4}-\d{2}-\d{2})/.exec(dated[0]?.question ?? '')?.[1];
    expect(dated[0]?.gold.value).toBe(asked);
    expect(oneLine(section(benchmark, '5. Tasks'))).toContain(
      'The third asks for the start date of the version in force on the day that version began, ' +
        'so its answer is the date in the question.',
    );
    // Accuracy on the set moves in whole trials over every answerable trial.
    const steps = answerable.length * config.trials;
    expect(oneLine(section(benchmark, '9. Statistics'))).toContain(
      `On the committed set, ${String(answerable.length)} answerable tasks with ` +
        `${String(config.trials)} trials each, accuracy moves in steps of one trial in ` +
        `${String(steps)} (about ${(100 / steps).toFixed(1)} points)`,
    );
  });

  it('has unanswerable tasks that can be told from their wording, as both documents say', () => {
    for (const task of facts) {
      expect(task.question, task.id).toContain('(CIK ');
      expect(task.question, task.id).toContain('XBRL concept');
    }
    const future = unanswerable.find((task) => task.id.startsWith('unanswerable-future'));
    const constructed = unanswerable.find((task) => task.id.startsWith('unanswerable-constructed'));
    expect(unanswerable).toHaveLength(2);
    const end = / to (\d{4}-\d{2}-\d{2})\)/.exec(future?.question ?? '')?.[1] ?? '';
    const cutoff = /on or before (\d{4}-\d{2}-\d{2})/.exec(future?.question ?? '')?.[1] ?? 'none';
    expect(end > cutoff).toBe(true);
    expect(constructed?.question).not.toContain('CIK');
    for (const task of unanswerable) {
      expect(task.question).not.toContain('XBRL concept');
    }
    expect(oneLine(readmeResults)).toContain('can be recognised from the question text');
    expect(oneLine(section(benchmark, '5. Tasks'))).toContain(
      'Both can be recognised from the question text alone.',
    );
  });
});
