import type { Outcome, Task, TrialRecord } from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import {
  absDecimal,
  compareDecimals,
  isZero,
  multiplyDecimals,
  parseDecimal,
  subtractDecimals,
  type Decimal,
} from '../core/decimal.ts';
import type { LoopEnd } from '../agent/loop.ts';
import {
  normalizeText,
  readGoldScale,
  readSubmittedDate,
  readSubmittedNumber,
} from './normalize.ts';

/**
 * Scoring settings that apply to a whole task set. `relativeTolerance` widens a number task's
 * tolerance to that fraction of the gold's magnitude when it is larger than the task's absolute
 * tolerance. The benchmark runner uses `STRICT_SCORING` unless its caller passes other options.
 */
export interface ScoringOptions {
  readonly relativeTolerance: Decimal;
}

/** No relative tolerance: a number is correct only within the task's absolute tolerance. */
export const STRICT_SCORING: ScoringOptions = { relativeTolerance: '0' as Decimal };

const hundred = '100' as Decimal;
const hundredth = '0.01' as Decimal;

function decimalOf(text: string): Decimal {
  const parsed = parseDecimal(text);
  if (!parsed.ok) {
    // The task schema admits only canonical decimals, so this is a programmer error.
    throw new Error(`not a decimal: ${text}`);
  }
  return parsed.value;
}

function isPercentUnit(unit: string): boolean {
  const u = unit.trim().toLowerCase();
  return u === 'percent' || u === '%';
}

/**
 * Whether a submitted number matches the gold. Both are compared in base units: the gold's value
 * and `absoluteTolerance` (stated in the gold's unit) are multiplied by the scale word of
 * `gold.unit`, so a gold in `USD millions` is read as millions of dollars. The submission is read
 * exactly and scaled by its own scale word; a bare number with no unit is taken to be in the
 * gold's scale, as the question asked. When the gold's unit is percent, a number marked as a
 * fraction is multiplied by 100, and when it is not, a number marked as a percent is divided by
 * 100. A value of the opposite sign to a non-zero gold is wrong whatever the tolerance. Otherwise
 * it is correct when `|value - gold|` is at most the larger of the scaled absolute tolerance and
 * `relativeTolerance * |gold|`. Throws for a gold unit with two scale words, a programmer error.
 */
export function numberMatches(
  answer: Pick<SubmitAnswer, 'value' | 'unit'>,
  gold: { readonly value: string; readonly unit: string },
  absoluteTolerance: string,
  options: ScoringOptions = STRICT_SCORING,
): boolean {
  const goldScale = readGoldScale(gold.unit);
  if (!goldScale.ok) {
    throw new Error(`gold unit has more than one scale: ${gold.unit}`);
  }
  const scale = goldScale.value;
  const read = readSubmittedNumber(answer.value, answer.unit, scale);
  if (!read.ok) {
    return false;
  }
  const expected = multiplyDecimals(decimalOf(gold.value), scale);
  let value = read.value.value;
  if (isPercentUnit(gold.unit)) {
    if (read.value.percent === false) {
      value = multiplyDecimals(value, hundred);
    }
  } else if (read.value.percent === true) {
    value = multiplyDecimals(value, hundredth);
  }
  if (!isZero(expected) && !isZero(value) && value.startsWith('-') !== expected.startsWith('-')) {
    return false;
  }
  const absolute = multiplyDecimals(decimalOf(absoluteTolerance), scale);
  const relative = multiplyDecimals(options.relativeTolerance, absDecimal(expected));
  const allowed = compareDecimals(absolute, relative) >= 0 ? absolute : relative;
  return compareDecimals(absDecimal(subtractDecimals(value, expected)), allowed) <= 0;
}

/** Whether a submitted date names the gold day exactly. */
export function dateMatches(value: string, gold: string): boolean {
  const read = readSubmittedDate(value);
  return read.ok && read.value === gold;
}

/** Whether submitted text equals any accepted text once both are normalized. */
export function textMatches(value: string, accepted: readonly string[]): boolean {
  const submitted = normalizeText(value);
  return submitted.length > 0 && accepted.some((text) => normalizeText(text) === submitted);
}

/**
 * The outcome of a submitted answer. On an unanswerable task, `not_found` is `abstained` (its
 * correct outcome) and anything else is `answered`. On an answerable task, `not_found` is
 * `abstained`; an answer of a different kind from the gold, or one that does not match it, is
 * `wrong`.
 */
export function scoreAnswer(
  task: Task,
  answer: SubmitAnswer,
  options: ScoringOptions = STRICT_SCORING,
): Extract<Outcome, 'correct' | 'wrong' | 'abstained' | 'answered'> {
  const { gold } = task;
  if (gold.kind === 'not_found') {
    return answer.kind === 'not_found' ? 'abstained' : 'answered';
  }
  if (answer.kind === 'not_found') {
    return 'abstained';
  }
  if (answer.kind !== gold.kind) {
    return 'wrong';
  }
  let matches: boolean;
  switch (gold.kind) {
    case 'number':
      matches = numberMatches(answer, gold, task.tolerance ?? '0', options);
      break;
    case 'date':
      matches = dateMatches(answer.value, gold.value);
      break;
    case 'text':
      matches = textMatches(answer.value, [gold.value]);
      break;
  }
  return matches ? 'correct' : 'wrong';
}

/** The outcome of a trial from how its loop ended. */
export function outcomeOf(
  task: Task,
  end: LoopEnd,
  options: ScoringOptions = STRICT_SCORING,
): Outcome {
  switch (end.kind) {
    case 'submitted':
      return scoreAnswer(task, end.answer, options);
    case 'no_submission':
      return 'no_submission';
    case 'limit':
      return 'limit_hit';
    case 'error':
      return 'error';
  }
}

/** The error code a trial record carries: set for `limit_hit` and `error`, null otherwise. */
export function errorCodeOf(end: LoopEnd): TrialRecord['errorCode'] {
  switch (end.kind) {
    case 'limit':
      return end.code;
    case 'error':
      return end.code;
    case 'submitted':
    case 'no_submission':
      return null;
  }
}

const accessionPattern = /^\d{10}-\d{2}-\d{6}$/;

/**
 * Whether any citation contains an accession from the gold's evidence, compared with dashes
 * removed, so `0000320193-23-000106` and `000032019323000106` both match. Evidence that is not an
 * accession, and tasks without evidence, never match.
 */
export function citationMatches(task: Task, answer: SubmitAnswer | null): boolean {
  if (answer === null || task.gold.kind === 'not_found') {
    return false;
  }
  const accessions = task.gold.evidence
    .filter((entry) => accessionPattern.test(entry))
    .map((entry) => entry.replaceAll('-', ''));
  return answer.citations.some((citation) => {
    const bare = citation.replaceAll('-', '');
    return accessions.some((accession) => bare.includes(accession));
  });
}
