import { ARM_NAMES, type ArmName } from '../contracts/bench.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import { formatMicroUsd, formatSeconds } from './format.ts';
import type { ArmSummary, ReportSummary } from './report.ts';

/** The width of the chart's viewBox, in pixels. Its height follows from the number of arms. */
export const CHART_WIDTH = 760;

const MARGIN = 24;
const BAR_X = 140;
/** The bar's length in pixels: 10 pixels a trial for the 48 answerable trials of the paid run. */
export const BAR_WIDTH = 480;
const BAR_HEIGHT = 28;
const ROW_PITCH = 68;

// Colours from a palette checked for colour-blind separation of neighbouring fills (blue, orange,
// violet) with a neutral grey for the remainder. The chart sits on its own light surface, so it
// reads the same in a light or a dark page.
const SURFACE = '#fcfcfb';
const BORDER = '#e1e0d9';
const TRACK = '#f0efec';
const INK = '#0b0b0b';
const INK_SECONDARY = '#52514e';
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

/** How a trial on an answerable task ended, as the chart groups it. */
export type SegmentKind = 'correct' | 'wrong' | 'abstained' | 'other';

interface SegmentStyle {
  readonly legend: string;
  /** How the description and a segment's tooltip name these trials after their count. */
  readonly phrase: string;
  readonly fill: string;
  /** The colour of a count printed inside the fill. */
  readonly ink: string;
}

const STYLES: Readonly<Record<SegmentKind, SegmentStyle>> = {
  correct: { legend: 'Correct', phrase: 'correct', fill: '#2a78d6', ink: '#ffffff' },
  wrong: { legend: 'Wrong', phrase: 'wrong', fill: '#eb6834', ink: '#ffffff' },
  abstained: { legend: 'Abstained', phrase: 'abstained', fill: '#6250d6', ink: '#ffffff' },
  other: {
    legend: 'No submission, limit or error',
    phrase: 'with no submission, limit or error',
    fill: '#898781',
    ink: INK,
  },
};

const KINDS: readonly SegmentKind[] = ['correct', 'wrong', 'abstained', 'other'];

const ARM_TOOLS: Readonly<Record<ArmName, string>> = {
  habitat: 'index tools',
  browse: 'web tools',
  closed: 'no tools',
};

/** The report's own caution on the index arm, as the README words it. */
export const CHART_FOOTNOTE =
  'The tasks are generated from the index, so the index is right on them by construction.';

/**
 * One stacked segment of an arm's bar. `start` and `width` are in hundredths of a pixel from the
 * start of the bar, so a bar's widths are whole numbers that add up to the bar exactly.
 */
export interface Segment {
  readonly kind: SegmentKind;
  readonly count: number;
  readonly start: number;
  readonly width: number;
}

function countOf(arm: ArmSummary, kind: SegmentKind): number {
  switch (kind) {
    case 'correct':
      return arm.correct;
    case 'wrong':
      return arm.wrong;
    case 'abstained':
      return arm.abstained;
    case 'other':
      return arm.noSubmission + arm.limitOrError;
  }
}

/**
 * The non-empty segments of an arm's bar over its answerable trials, in the order correct, wrong,
 * abstained, other, for a bar `width` pixels long. Each boundary is the cumulative share rounded
 * half up to a hundredth of a pixel, so the widths always add up to the bar. Empty when the arm
 * has no answerable trial.
 */
export function barSegments(arm: ArmSummary, width: number = BAR_WIDTH): Segment[] {
  const total = arm.answerableTrials;
  if (total === 0) {
    return [];
  }
  const span = width * 100;
  // Integer arithmetic throughout: a double would let the last boundary miss the bar's end.
  const boundary = (cumulative: number): number =>
    Math.floor((2 * span * cumulative + total) / (2 * total));
  const segments: Segment[] = [];
  let cumulative = 0;
  for (const kind of KINDS) {
    const count = countOf(arm, kind);
    const start = boundary(cumulative);
    cumulative += count;
    if (count > 0) {
      segments.push({ kind, count, start, width: boundary(cumulative) - start });
    }
  }
  return segments;
}

// A deliberately generous estimate of a bold 12px digit, so a printed count never overflows.
const DIGIT_WIDTH = 7.5;
const LABEL_PADDING = 6;

/** True when a segment `width` hundredths of a pixel wide has room for its count printed inside. */
export function labelFits(count: number, width: number): boolean {
  const text = String(count).length * DIGIT_WIDTH + 2 * LABEL_PADDING + 2;
  return width >= text * 100;
}

/** `text` safe as SVG character data or as a double- or single-quoted attribute value. */
export function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Hundredths of a pixel as the shortest decimal: 4800 gives 48, 1250 gives 12.5. */
function px(hundredths: number): string {
  const whole = Math.trunc(hundredths / 100);
  const fraction = hundredths % 100;
  if (fraction === 0) {
    return String(whole);
  }
  return `${String(whole)}.${String(fraction).padStart(2, '0').replace(/0$/, '')}`;
}

function text(
  x: number | string,
  y: number,
  content: string,
  attributes: Readonly<Record<string, string>> = {},
): string {
  const extra = Object.entries(attributes)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join('');
  return `<text x="${String(x)}" y="${String(y)}"${extra}>${escapeXml(content)}</text>`;
}

function costText(arm: ArmSummary, dryRun: boolean): string {
  if (arm.trials === 0) {
    return 'no trial';
  }
  // The same formatting as the report's cost and time columns, from the same summary fields.
  const cost = formatMicroUsd(BigInt(arm.costMicroUsd), 4, BigInt(arm.trials));
  const label = dryRun ? 'Estimated cost per trial' : 'Cost per trial';
  return `${label} ${cost}, median time ${formatSeconds(arm.p50Ms)}`;
}

function scoreText(arm: ArmSummary): string {
  return arm.answerableTrials === 0
    ? 'no answerable trial'
    : `${String(arm.correct)} of ${String(arm.answerableTrials)} correct`;
}

function titleText(summary: ReportSummary): string {
  const models = summary.models.join(', ') || 'n/a';
  const tasks =
    summary.completeTasks === summary.plannedTasks
      ? `${String(summary.plannedTasks)} tasks`
      : `${String(summary.completeTasks)} of ${String(summary.plannedTasks)} tasks complete`;
  const head = summary.dryRun ? 'Dry run of the benchmark' : 'Benchmark outcomes';
  return `${head}, ${models} on ${tasks}`;
}

function subtitleText(summary: ReportSummary): string {
  return (
    `${String(summary.trials)} trials per task and arm on the ${String(summary.answerableTasks)} ` +
    `answerable tasks, ${String(summary.answerableTasks * summary.trials)} per arm`
  );
}

const DRY_RUN_NOTE =
  'Dry run with a scripted model: these numbers exercise the harness and say nothing about any model.';

function description(summary: ReportSummary, arms: readonly ArmSummary[]): string {
  const lines = arms.map((arm) => {
    const counts = KINDS.map((kind) => {
      const count = String(countOf(arm, kind));
      return kind === 'correct'
        ? `${count} of ${String(arm.answerableTrials)} correct`
        : `${count} ${STYLES[kind].phrase}`;
    });
    return `${arm.arm} (${ARM_TOOLS[arm.arm]}): ${counts.join(', ')}; ${costText(arm, summary.dryRun).toLowerCase()}.`;
  });
  return [
    `${subtitleText(summary)}.`,
    ...(summary.dryRun ? [DRY_RUN_NOTE] : []),
    ...lines,
    CHART_FOOTNOTE,
  ].join(' ');
}

function legend(y: number): string[] {
  const out: string[] = [];
  let x = BAR_X;
  for (const kind of KINDS) {
    const style = STYLES[kind];
    out.push(
      `<rect x="${String(x)}" y="${String(y - 10)}" width="12" height="12" rx="3" fill="${style.fill}"/>`,
      text(x + 18, y, style.legend),
    );
    // An estimate of the 12px label's width; the gap after it absorbs the error.
    x += 18 + Math.ceil(style.legend.length * 6.6) + 22;
  }
  return out;
}

function bar(arm: ArmSummary, y: number): string[] {
  const segments = barSegments(arm);
  const out = [
    `<rect x="${String(BAR_X)}" y="${String(y)}" width="${String(BAR_WIDTH)}" height="${String(BAR_HEIGHT)}" rx="4" fill="${TRACK}"/>`,
  ];
  const origin = BAR_X * 100;
  segments.forEach((segment, i) => {
    const style = STYLES[segment.kind];
    // A 2px gap of surface between neighbours separates the fills without drawing a border.
    const left = i > 0 && segment.width > 400 ? 100 : 0;
    const right = i < segments.length - 1 && segment.width > 400 ? 100 : 0;
    const x = origin + segment.start + left;
    const width = segment.width - left - right;
    const label = `${arm.arm}: ${String(segment.count)} of ${String(arm.answerableTrials)} ${style.phrase}`;
    out.push(
      `<rect x="${px(x)}" y="${String(y)}" width="${px(width)}" height="${String(BAR_HEIGHT)}" rx="4" fill="${style.fill}"><title>${escapeXml(label)}</title></rect>`,
    );
    if (labelFits(segment.count, width)) {
      out.push(
        text(px(x + LABEL_PADDING * 100 + 200), y + 19, String(segment.count), {
          fill: style.ink,
          'font-size': '12',
          'font-weight': '600',
        }),
      );
    }
  });
  return out;
}

function row(arm: ArmSummary, top: number, dryRun: boolean): string[] {
  return [
    `<g>`,
    text(MARGIN, top + 19, arm.arm, { 'font-size': '15', 'font-weight': '600', fill: INK }),
    text(MARGIN, top + 46, ARM_TOOLS[arm.arm]),
    ...bar(arm, top),
    text(CHART_WIDTH - MARGIN, top + 19, scoreText(arm), {
      'text-anchor': 'end',
      'font-size': '13',
      'font-weight': '600',
      fill: INK,
    }),
    text(BAR_X, top + 46, costText(arm, dryRun)),
    `</g>`,
  ];
}

function indent(lines: readonly string[]): string[] {
  let depth = 1;
  return lines.map((line) => {
    if (line.startsWith('</g')) {
      depth -= 1;
    }
    const out = `${'  '.repeat(depth)}${line}`;
    if (line === '<g>' || (line.startsWith('<g ') && !line.endsWith('/>'))) {
      depth += 1;
    }
    return out;
  });
}

function refuse(message: string): Result<string, HabitatError> {
  return err({ code: ErrorCode.E_BAD_INPUT, message: `E_BAD_INPUT: ${message}` });
}

/**
 * The results of a run as one self-contained SVG 1.1 document: a stacked bar per arm, in the
 * order habitat, browse, closed, over its trials on answerable tasks, with its count of correct
 * trials, its cost per trial and its median time. Every figure is read from `summary`, the object
 * the text report is rendered from, and formatted as the report formats it. The output depends on
 * nothing else, so the same summary always gives the same bytes. A dry run is labelled as one.
 * Fails with `E_BAD_INPUT` when there is no summary or no complete task to draw.
 */
export function renderChart(summary: ReportSummary | null): Result<string, HabitatError> {
  if (summary === null) {
    return refuse('the run holds no trial record yet, so there is no chart to draw.');
  }
  if (summary.completeTasks === 0) {
    return refuse(
      'no task of the run has every arm and trial recorded, so there is no chart to draw.',
    );
  }
  const arms = ARM_NAMES.flatMap((name) => summary.arms.filter((arm) => arm.arm === name));
  const title = titleText(summary);
  const body: string[] = [
    text(MARGIN, 38, title, { 'font-size': '18', 'font-weight': '600', fill: INK }),
    text(MARGIN, 62, subtitleText(summary), { 'font-size': '13' }),
  ];
  let y = 62;
  if (summary.dryRun) {
    y += 20;
    body.push(text(MARGIN, y, DRY_RUN_NOTE, { 'font-size': '13', fill: INK }));
  }
  y += 32;
  body.push(...legend(y));
  let top = y + 22;
  for (const arm of arms) {
    body.push(...row(arm, top, summary.dryRun));
    top += ROW_PITCH;
  }
  const rule = top + 2;
  body.push(
    `<line x1="${String(MARGIN)}" y1="${String(rule)}" x2="${String(CHART_WIDTH - MARGIN)}" y2="${String(rule)}" stroke="${BORDER}" stroke-width="1"/>`,
    text(MARGIN, rule + 24, CHART_FOOTNOTE),
  );
  const height = rule + 44;
  const size = `width="${String(CHART_WIDTH)}" height="${String(height)}"`;
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" ${size} viewBox="0 0 ${String(CHART_WIDTH)} ${String(height)}" font-family="${FONT}" font-size="12" fill="${INK_SECONDARY}">`,
    ...indent([
      `<title>${escapeXml(title)}</title>`,
      `<desc>${escapeXml(description(summary, arms))}</desc>`,
      `<rect x="0.5" y="0.5" width="${String(CHART_WIDTH - 1)}" height="${String(height - 1)}" rx="8" fill="${SURFACE}" stroke="${BORDER}"/>`,
      ...body,
    ]),
    '</svg>',
  ];
  return ok(`${lines.join('\n')}\n`);
}
