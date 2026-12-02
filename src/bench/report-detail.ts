import type { ArmName, Task, TrialRecord } from '../contracts/bench.ts';
import { formatMicroUsd, formatRatio } from './format.ts';
import { countedRun, type ReportOptions } from './report.ts';
import {
  transcriptCounts,
  type TranscriptCounts,
  type TranscriptFile,
} from './report-transcripts.ts';

/** What the detailed report needs besides the records and tasks. */
export interface DetailOptions {
  /** The web search fee per 1,000 searches, in micro-dollars, and the date of its price table. */
  readonly webSearchPerThousandMicroUsd: number;
  readonly pricesAsOf: string;
  /** The run's transcript files, or null when the run folder has no transcripts folder. */
  readonly transcripts: readonly TranscriptFile[] | null;
}

/** A count out of a number of trials. */
export interface Count {
  readonly count: number;
  readonly of: number;
}

/** Outcomes of one kind of task: correct trials when answerable, abstained trials otherwise. */
export interface KindRow {
  readonly kind: string;
  readonly families: readonly string[];
  readonly answerable: boolean;
  readonly tasks: number;
  readonly arms: readonly Count[];
}

/** Outcomes of one task, counted as in `KindRow`. */
export interface TaskRow {
  readonly task: string;
  readonly kind: string;
  readonly answerable: boolean;
  readonly arms: readonly Count[];
  /** Whether the closed arm was correct in every trial; null for an unanswerable task or no closed arm. */
  readonly closedAllCorrect: boolean | null;
}

/**
 * The control for answers known from memory: the answerable tasks the closed arm did not answer
 * correctly in a majority of its trials, and each arm's correct trials on them.
 */
export interface MemoryControl {
  readonly answerableTasks: number;
  readonly closedAllCorrect: number;
  readonly mostTrialsCorrect: number;
  readonly tasks: number;
  readonly arms: readonly Count[];
}

/** Citations of one arm's answers on SEC fact tasks. */
export interface CitationRow {
  readonly answers: number;
  readonly cited: number;
  readonly correct: number;
  readonly correctCited: number;
}

/** Calls of one tool by one arm. */
export interface ToolRow {
  readonly arm: ArmName;
  readonly tool: string;
  readonly calls: number;
  readonly trials: number;
}

/** One arm's cost, split into tokens and search fees. */
export interface CostRow {
  readonly label: string;
  readonly recordedMicroUsd: number;
  readonly searches: number;
  /** Cost of the trials on answerable tasks, and the correct trials among them. */
  readonly answerableMicroUsd: number;
  readonly correct: number;
}

/** Everything the detailed report shows. */
export interface ReportDetail {
  readonly dryRun: boolean;
  readonly arms: readonly ArmName[];
  readonly trials: number;
  readonly kinds: readonly KindRow[];
  readonly tasks: readonly TaskRow[];
  readonly memory: MemoryControl | null;
  readonly secFactTasks: number;
  readonly citations: readonly CitationRow[];
  readonly tools: readonly ToolRow[];
  readonly toolFree: readonly Count[];
  readonly transcripts: TranscriptCounts | null;
  readonly cost: readonly CostRow[];
  readonly webSearchPerThousandMicroUsd: number;
  readonly pricesAsOf: string;
}

/**
 * A task's kind: its id without the trailing number when it has one, as the generator names its
 * tasks (`regulation-02` is `regulation`, stored under the family `lookup`), otherwise its family.
 */
export function taskKind(task: Task): string {
  return /^(.+)-\d+$/.exec(task.id)?.[1] ?? task.family;
}

// The accession shape `citationMatches` in scoring.ts compares citations against.
const accessionPattern = /^\d{10}-\d{2}-\d{6}$/;

function isSecFactTask(task: Task): boolean {
  return task.gold.kind !== 'not_found' && task.gold.evidence.some((e) => accessionPattern.test(e));
}

function isAnswer(record: TrialRecord): boolean {
  return record.submission !== null && record.submission.kind !== 'not_found';
}

/**
 * The detail of a run's records, or null when there are none: outcomes by kind and by task, the
 * control for answers known from memory, citations, tool calls, tool errors and fetched hosts
 * from the transcripts, and cost. It counts the same records as `summarize`.
 */
export function detailOf(
  records: readonly TrialRecord[],
  allTasks: readonly Task[],
  options: ReportOptions,
  extras: DetailOptions,
): ReportDetail | null {
  if (records.length === 0) {
    return null;
  }
  const { complete, counted } = countedRun(records, allTasks, options);
  const arms = options.arms;
  const scored = (task: Task) => (task.gold.kind === 'not_found' ? 'abstained' : 'correct');
  const countFor = (arm: ArmName, tasks: readonly Task[]): Count => {
    const ids = new Set(tasks.map((task) => task.id));
    const own = counted.filter((record) => record.arm === arm && ids.has(record.task));
    const hits = own.filter((record) => {
      const task = tasks.find((entry) => entry.id === record.task);
      return task !== undefined && record.outcome === scored(task);
    });
    return { count: hits.length, of: own.length };
  };

  const kindNames = [...new Set(complete.map(taskKind))];
  const kinds = kindNames.flatMap((kind): KindRow[] => {
    const own = complete.filter((task) => taskKind(task) === kind);
    // A kind made of both answerable and unanswerable tasks is split, so the two never mix.
    return [true, false].flatMap((answerable) => {
      const tasks = own.filter((task) => (task.gold.kind !== 'not_found') === answerable);
      return tasks.length === 0
        ? []
        : [
            {
              kind,
              families: [...new Set(tasks.map((task) => task.family))],
              answerable,
              tasks: tasks.length,
              arms: arms.map((arm) => countFor(arm, tasks)),
            },
          ];
    });
  });

  const hasClosed = arms.includes('closed');
  const closedCorrect = (task: Task): number => countFor('closed', [task]).count;
  const taskRows = complete.map((task): TaskRow => ({
    task: task.id,
    kind: taskKind(task),
    answerable: task.gold.kind !== 'not_found',
    arms: arms.map((arm) => countFor(arm, [task])),
    closedAllCorrect:
      !hasClosed || task.gold.kind === 'not_found' ? null : closedCorrect(task) === options.trials,
  }));

  const answerable = complete.filter((task) => task.gold.kind !== 'not_found');
  // "A majority" is more than half the trials; the control keeps the tasks at or below half.
  const notMostlyKnown = answerable.filter((task) => closedCorrect(task) * 2 <= options.trials);
  const memory: MemoryControl | null = hasClosed
    ? {
        answerableTasks: answerable.length,
        closedAllCorrect: taskRows.filter((row) => row.closedAllCorrect === true).length,
        mostTrialsCorrect: Math.floor(options.trials / 2),
        tasks: notMostlyKnown.length,
        arms: arms.map((arm) => countFor(arm, notMostlyKnown)),
      }
    : null;

  const secTasks = new Set(complete.filter(isSecFactTask).map((task) => task.id));
  const citations = arms.map((arm): CitationRow => {
    const answers = counted.filter(
      (record) => record.arm === arm && secTasks.has(record.task) && isAnswer(record),
    );
    const correct = answers.filter((record) => record.outcome === 'correct');
    return {
      answers: answers.length,
      cited: answers.filter((record) => record.citationMatch).length,
      correct: correct.length,
      correctCited: correct.filter((record) => record.citationMatch).length,
    };
  });

  const tools = arms.flatMap((arm): ToolRow[] => {
    const own = counted.filter((record) => record.arm === arm);
    const calls = new Map<string, number>();
    for (const record of own) {
      for (const [tool, count] of record.toolCalls) {
        calls.set(tool, (calls.get(tool) ?? 0) + count);
      }
    }
    return [...calls.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tool, count]) => ({ arm, tool, calls: count, trials: own.length }));
  });
  const toolFree = arms.map((arm): Count => {
    const own = counted.filter((record) => record.arm === arm);
    const none = own.filter((record) =>
      record.toolCalls.every(([tool, count]) => tool === 'submit_answer' || count === 0),
    );
    return { count: none.length, of: own.length };
  });

  const answerableIds = new Set(answerable.map((task) => task.id));
  const costOf = (label: string, own: readonly TrialRecord[]): CostRow => {
    const onAnswerable = own.filter((record) => answerableIds.has(record.task));
    return {
      label,
      recordedMicroUsd: own.reduce((sum, record) => sum + record.costMicroUsd, 0),
      searches: own.reduce((sum, record) => sum + record.usage.webSearchRequests, 0),
      answerableMicroUsd: onAnswerable.reduce((sum, record) => sum + record.costMicroUsd, 0),
      correct: onAnswerable.filter((record) => record.outcome === 'correct').length,
    };
  };
  const cost = [
    ...arms.map((arm) =>
      costOf(
        arm,
        counted.filter((record) => record.arm === arm),
      ),
    ),
    costOf('all arms', counted),
  ];

  return {
    dryRun: options.dryRun,
    arms,
    trials: options.trials,
    kinds,
    tasks: taskRows,
    memory,
    secFactTasks: answerable.filter((task) => secTasks.has(task.id)).length,
    citations,
    tools,
    toolFree,
    transcripts: extras.transcripts === null ? null : transcriptCounts(extras.transcripts, counted),
    cost,
    webSearchPerThousandMicroUsd: extras.webSearchPerThousandMicroUsd,
    pricesAsOf: extras.pricesAsOf,
  };
}

function of(count: Count): string {
  return `${String(count.count)} of ${String(count.of)}`;
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function armList(arms: readonly ArmName[], counts: readonly Count[]): string {
  return arms.map((arm, i) => `${arm} ${of(counts[i] ?? { count: 0, of: 0 })}`).join(', ');
}

function kindTable(detail: ReportDetail, answerable: boolean): string[] {
  const rows = detail.kinds.filter((kind) => kind.answerable === answerable);
  if (rows.length === 0) {
    return [];
  }
  return [
    row(['Kind', 'Family', 'Tasks', ...detail.arms]),
    row(['---', '---', '---:', ...detail.arms.map(() => '---:')]),
    ...rows.map((kind) =>
      row([kind.kind, kind.families.join(', '), String(kind.tasks), ...kind.arms.map(of)]),
    ),
  ];
}

function kindSection(detail: ReportDetail): string[] {
  const unanswerable = kindTable(detail, false);
  return [
    '### Outcomes by kind',
    '',
    "Kind is a task's id without its number; Family is the field the task file carries, which " +
      'stores regulation questions under lookup. Cells are correct trials of trials.',
    '',
    ...kindTable(detail, true),
    ...(unanswerable.length === 0
      ? []
      : [
          '',
          'Unanswerable kinds, kept apart: cells are trials that answered not_found, the correct ' +
            'outcome there, of trials.',
          '',
          ...unanswerable,
        ]),
  ];
}

function taskSection(detail: ReportDetail): string[] {
  const closed = detail.memory !== null;
  const lines = [
    '### Outcomes by task',
    '',
    'Cells are correct trials of trials on answerable tasks, and trials that answered not_found ' +
      'of trials on unanswerable ones.' +
      (closed
        ? ' Closed all correct marks the answerable tasks the closed arm, which has no tool, ' +
          'answered correctly in every trial.'
        : ''),
    '',
    row(['Task', 'Kind', 'Counted', ...detail.arms, ...(closed ? ['Closed all correct'] : [])]),
    row(['---', '---', '---', ...detail.arms.map(() => '---:'), ...(closed ? ['---'] : [])]),
    ...detail.tasks.map((task) =>
      row([
        task.task,
        task.kind,
        task.answerable ? 'correct' : 'abstained',
        ...task.arms.map(of),
        ...(closed
          ? [task.closedAllCorrect === null ? 'n/a' : task.closedAllCorrect ? 'yes' : 'no']
          : []),
      ]),
    ),
  ];
  const memory = detail.memory;
  if (memory !== null) {
    const most = String(memory.mostTrialsCorrect);
    lines.push(
      '',
      `Answerable tasks the closed arm answered correctly in every trial: ` +
        `${String(memory.closedAllCorrect)} of ${String(memory.answerableTasks)}.`,
      '',
      `Control for answers known from memory: the answerable tasks the closed arm did not answer ` +
        `correctly in a majority of its trials (at most ${most} of ${String(detail.trials)}) are ` +
        `${String(memory.tasks)} of ${String(memory.answerableTasks)}. Correct trials on them: ` +
        (memory.tasks === 0 ? 'none to count.' : `${armList(detail.arms, memory.arms)}.`) +
        ' This sets aside the tasks this model answered from memory in this run; it does not ' +
        'show that the model could not answer the others from memory.',
    );
  }
  return lines;
}

function citationSection(detail: ReportDetail): string[] {
  return [
    '### Citations',
    '',
    row([
      'Arm',
      'Answers on SEC fact tasks',
      'Cite a gold accession',
      'Correct answers',
      'Correct and cite a gold accession',
    ]),
    row(['---', '---:', '---:', '---:', '---:']),
    ...detail.arms.map((arm, i) => {
      const c = detail.citations[i] ?? { answers: 0, cited: 0, correct: 0, correctCited: 0 };
      return row([
        arm,
        String(c.answers),
        String(c.cited),
        String(c.correct),
        String(c.correctCited),
      ]);
    }),
    '',
    'An answer is a submission other than not_found. SEC fact tasks are the ' +
      `${String(detail.secFactTasks)} answerable tasks whose gold evidence includes an SEC ` +
      'accession number; regulation tasks are not among them. A citation counts when its text ' +
      'contains a gold accession, with or without dashes, so a filing URL that carries one ' +
      'counts, and one is enough for a task with two. The index prints the accession of each ' +
      'value in its answers, so the habitat arm can cite one by copying it. A match shows that ' +
      'an answer names a filing the gold was read from, not that its value was read there; a ' +
      'miss does not make an answer wrong.',
  ];
}

function toolSection(detail: ReportDetail): string[] {
  return [
    '### Tool calls',
    '',
    row(['Arm', 'Tool', 'Calls', 'Per trial']),
    row(['---', '---', '---:', '---:']),
    ...detail.tools.map((tool) =>
      row([
        tool.arm,
        tool.tool,
        String(tool.calls),
        tool.trials === 0 ? 'n/a' : formatRatio(BigInt(tool.calls), BigInt(tool.trials), 2),
      ]),
    ),
    '',
    `Trials that called no tool other than submit_answer: ${armList(detail.arms, detail.toolFree)}.`,
    '',
    'Counted from the records: every call the model made, server tools included. With the ' +
      "provider's dynamic filtering on, the browse arm's model can run code over search and " +
      'fetch results, and each such run is a code_execution call.',
  ];
}

function transcriptSection(detail: ReportDetail): string[] {
  const counts = detail.transcripts;
  const heading = ['### Tool errors and fetched hosts', ''];
  if (counts === null) {
    return [
      ...heading,
      'This run folder has no transcripts folder, so tool errors and fetched hosts are not ' +
        'counted.',
    ];
  }
  const torn =
    counts.tornLines === 0
      ? ''
      : counts.tornLines === 1
        ? ' One torn last line was skipped.'
        : ` ${String(counts.tornLines)} torn last lines were skipped.`;
  const lines = [
    ...heading,
    `Read from the last transcript of each counted trial: ${String(counts.found)} of ` +
      `${String(counts.trials)} trials have one.${torn}`,
    '',
  ];
  if (counts.toolErrors.length === 0) {
    lines.push('No tool result was marked as an error.');
  } else {
    lines.push(
      row(['Arm', 'Tool', 'Code', 'Error results']),
      row(['---', '---', '---', '---:']),
      ...counts.toolErrors.map((entry) =>
        row([entry.arm, entry.tool, entry.code, String(entry.count)]),
      ),
      '',
      "The code is the provider's error code for a server tool, and the code a Habitat tool's " +
        'message starts with.',
    );
  }
  lines.push('');
  if (counts.fetchHosts.length === 0) {
    lines.push('No web_fetch request was made.');
  } else {
    lines.push(
      'Hosts of the URLs passed to web_fetch, whether or not the fetch succeeded:',
      '',
      row(['Arm', 'Host', 'Requests']),
      row(['---', '---', '---:']),
      ...counts.fetchHosts.map((entry) => row([entry.arm, entry.host, String(entry.count)])),
    );
  }
  return lines;
}

/**
 * A recorded cost split into web search fees and token cost, both in thousandths of a
 * micro-dollar so that a fee per search is exact: the fees are the searches times the fee per
 * 1,000, and the token cost is the rest. The two add up to the recorded cost by construction.
 */
export function splitCost(
  recordedMicroUsd: number,
  searches: number,
  webSearchPerThousandMicroUsd: number,
): { readonly fees: bigint; readonly tokens: bigint } {
  const fees = BigInt(searches) * BigInt(webSearchPerThousandMicroUsd);
  return { fees, tokens: BigInt(recordedMicroUsd) * 1000n - fees };
}

function costSection(detail: ReportDetail): string[] {
  const fee = BigInt(detail.webSearchPerThousandMicroUsd);
  const estimated = detail.dryRun ? 'Estimated cost' : 'Recorded cost';
  return [
    '### Cost',
    '',
    row([
      'Arm',
      estimated,
      'Token cost',
      'Web searches',
      'Web search fees',
      'Correct answers',
      'Cost per correct answer',
    ]),
    row(['---', '---:', '---:', '---:', '---:', '---:', '---:']),
    ...detail.cost.map((entry) => {
      const { fees, tokens } = splitCost(
        entry.recordedMicroUsd,
        entry.searches,
        detail.webSearchPerThousandMicroUsd,
      );
      return row([
        entry.label,
        formatMicroUsd(BigInt(entry.recordedMicroUsd), 4),
        formatMicroUsd(tokens, 4, 1000n),
        String(entry.searches),
        formatMicroUsd(fees, 4, 1000n),
        String(entry.correct),
        entry.correct === 0
          ? 'n/a'
          : formatMicroUsd(BigInt(entry.answerableMicroUsd), 4, BigInt(entry.correct)),
      ]);
    }),
    '',
    'Web searches are the searches the provider billed, from the usage of each response; their ' +
      `fee is ${formatMicroUsd(fee, 2)} per 1,000 searches, from the price table dated ` +
      `${detail.pricesAsOf}. The run does not record which table priced it, so the split ` +
      'assumes the fee has not changed since. Token cost is the recorded cost less those fees, ' +
      "where a trial's recorded cost is the exact cost of all its responses rounded up to a " +
      'whole micro-dollar. Cost per correct answer divides the cost of all trials on answerable ' +
      'tasks by the correct ones among them.',
  ];
}

/** The detailed sections as Markdown, in a fixed format, to follow `renderReport`'s block. */
export function renderDetail(detail: ReportDetail): string {
  const sections = [
    kindSection(detail),
    taskSection(detail),
    citationSection(detail),
    toolSection(detail),
    transcriptSection(detail),
    costSection(detail),
  ];
  return `${sections.map((lines) => lines.join('\n')).join('\n\n')}\n`;
}
