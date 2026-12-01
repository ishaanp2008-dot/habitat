import { closeSync, existsSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { z } from 'zod';
import { ARM_NAMES, type TrialErrorCode, type TrialRecord } from '../contracts/bench.ts';
import { ErrorCode } from '../contracts/errors.ts';
import { submitAnswerInput } from '../contracts/tools.ts';
import { unitKey } from './schedule.ts';

const count = z.int().min(0);

const usageSchema = z.strictObject({
  inputTokens: count,
  outputTokens: count,
  cacheWrite5mTokens: count,
  cacheWrite1hTokens: count,
  cacheReadTokens: count,
  webSearchRequests: count,
  webFetchRequests: count,
});

const errorCodes = [
  ...Object.values(ErrorCode),
  'limit_requests',
  'limit_wall',
  'limit_tokens',
] as const;

/** The schema of one line of `records.jsonl`. */
export const trialRecordSchema = z.strictObject({
  task: z.string().min(1),
  arm: z.enum(ARM_NAMES as readonly [TrialRecord['arm'], ...TrialRecord['arm'][]]),
  trial: z.int().min(1),
  model: z.string().min(1),
  outcome: z.enum([
    'correct',
    'wrong',
    'abstained',
    'answered',
    'no_submission',
    'limit_hit',
    'error',
  ]),
  submission: submitAnswerInput.nullable(),
  citationMatch: z.boolean(),
  usage: usageSchema,
  costMicroUsd: count,
  requests: count,
  toolCalls: z.array(z.tuple([z.string(), count])),
  timing: z.strictObject({
    totalMs: z.number().min(0),
    modelMs: z.number().min(0),
    toolMs: z.number().min(0),
  }),
  errorCode: z.enum(errorCodes).nullable(),
});

/** The text of one record line, ending in `\n`. */
export function recordLine(record: TrialRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/**
 * Every record in `text`, one per line. A last line without its `\n` is a write that was cut off
 * and is ignored; any other line that is not a valid record throws, because a records file is
 * only ever written by the runner.
 */
export function parseRecords(text: string): TrialRecord[] {
  const lines = text.split('\n');
  // The piece after the last newline is empty for a complete file and a torn write otherwise.
  lines.pop();
  return lines.map((line, index) => {
    const parsed = trialRecordSchema.safeParse(JSON.parse(line));
    if (!parsed.success) {
      throw new Error(`records line ${String(index + 1)} is not a trial record`);
    }
    return parsed.data;
  });
}

/**
 * The last record of each unit, in the order units first appear. A unit run again after a resume
 * is represented by its newest record.
 */
export function latestRecords(records: readonly TrialRecord[]): TrialRecord[] {
  const latest = new Map<string, TrialRecord>();
  for (const record of records) {
    latest.set(unitKey(record), record);
  }
  return [...latest.values()];
}

/**
 * The error codes of trials a stop of the whole run cut short: the run's own cap
 * (`E_BUDGET_CAP`) or the provider's spending limit (`E_SPEND_LIMIT`). Such a trial says nothing
 * about its arm, so it is not scored, and a resumed run plays it again.
 */
export const RUN_STOP_CODES: readonly TrialErrorCode[] = [
  ErrorCode.E_BUDGET_CAP,
  ErrorCode.E_SPEND_LIMIT,
];

/** Whether a record is of a trial a run stop cut short (`RUN_STOP_CODES`). */
export function isRunStop(record: TrialRecord): boolean {
  return record.errorCode !== null && RUN_STOP_CODES.includes(record.errorCode);
}

/**
 * The complete lines of an append-only log file, each ending in `\n`, after cutting a torn last
 * line off the file itself so later appends start on a fresh line. A missing file is empty.
 */
export function readLogFile(path: string): string {
  if (!existsSync(path)) {
    return '';
  }
  const text = readFileSync(path, 'utf8');
  const complete = text.lastIndexOf('\n') + 1;
  if (complete < text.length) {
    const fd = openSync(path, 'r+');
    try {
      ftruncateSync(fd, Buffer.byteLength(text.slice(0, complete)));
    } finally {
      closeSync(fd);
    }
  }
  return text.slice(0, complete);
}

/** Appends `line` to a log file as a single write, so a crash leaves at most one torn line. */
export function appendLogLine(path: string, line: string): void {
  const fd = openSync(path, 'a');
  try {
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
}

/** Reads a records file with `readLogFile`. A missing file holds no records. */
export function readRecordsFile(path: string): TrialRecord[] {
  return parseRecords(readLogFile(path));
}

/** Appends one record as a single write, so a crash leaves at most one torn line. */
export function appendRecord(path: string, record: TrialRecord): void {
  appendLogLine(path, recordLine(record));
}
