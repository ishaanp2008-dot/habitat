import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ARM_NAMES, type ArmName, type TrialRecord } from '../contracts/bench.ts';
import { RUN_FILES } from './runner.ts';
import { unitKey } from './schedule.ts';

/** One transcript file of a run folder: its name inside `transcripts/` and its text. */
export interface TranscriptFile {
  readonly name: string;
  readonly text: string;
}

/** How often one arm's tool results came back marked as errors, by tool and code. */
export interface ToolErrorCount {
  readonly arm: ArmName;
  readonly tool: string;
  readonly code: string;
  readonly count: number;
}

/** How often one arm asked `web_fetch` for a URL on one host. */
export interface HostCount {
  readonly arm: ArmName;
  readonly host: string;
  readonly count: number;
}

/** What the transcripts of the counted trials show about tool use. */
export interface TranscriptCounts {
  /** Counted trials with a transcript, and counted trials in all. */
  readonly found: number;
  readonly trials: number;
  /** Last lines cut off by a write that never finished, skipped. */
  readonly tornLines: number;
  readonly toolErrors: readonly ToolErrorCount[];
  readonly fetchHosts: readonly HostCount[];
}

const namePattern = /^([a-z0-9][a-z0-9-]*)\.([a-z]+)\.(\d+)\.(\d+)\.jsonl$/;

/** The unit and attempt a transcript file name stands for, or null for any other name. */
export function parseTranscriptName(name: string): {
  readonly task: string;
  readonly arm: ArmName;
  readonly trial: number;
  readonly attempt: number;
} | null {
  const match = namePattern.exec(name);
  if (match === null) {
    return null;
  }
  const [, task = '', arm = '', trial = '', attempt = ''] = match;
  const known = ARM_NAMES.find((entry) => entry === arm);
  return known === undefined
    ? null
    : { task, arm: known, trial: Number(trial), attempt: Number(attempt) };
}

const toolCall = z.looseObject({
  kind: z.literal('tool_call'),
  name: z.string(),
  input: z.unknown(),
});
const toolResult = z.looseObject({
  kind: z.literal('tool_result'),
  name: z.string(),
  isError: z.boolean(),
  text: z.string(),
});
const anyEvent = z.looseObject({ kind: z.string() });

// A server tool's result carries the provider's error code as its whole text; a Habitat tool's
// message starts with its code and a colon. Anything else is counted as `other`.
function errorCode(text: string): string {
  const head = text.split(':', 1)[0]?.trim() ?? '';
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(head) ? head : 'other';
}

function hostOf(input: unknown): string {
  const url = typeof input === 'object' && input !== null && 'url' in input ? input.url : undefined;
  if (typeof url !== 'string') {
    return '(no url)';
  }
  try {
    return new URL(url).hostname || '(no host)';
  } catch {
    return '(not a url)';
  }
}

function tally<T>(counts: Map<string, [T, number]>, key: string, value: T): void {
  const entry = counts.get(key);
  counts.set(key, [value, (entry?.[1] ?? 0) + 1]);
}

function byCountThenName<T extends { readonly count: number }>(
  name: (entry: T) => string,
): (a: T, b: T) => number {
  return (a, b) => b.count - a.count || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0);
}

/**
 * Tool errors and fetched hosts from the transcripts of the counted trials. A unit run more than
 * once keeps one transcript per attempt; its last attempt is the one its final record came from,
 * so only that one is read. A last line without its newline is a torn write and is skipped; any
 * other line that is not a transcript event throws, because only the runner writes these files.
 */
export function transcriptCounts(
  files: readonly TranscriptFile[],
  counted: readonly TrialRecord[],
): TranscriptCounts {
  const armOf = new Map(counted.map((record) => [unitKey(record), record.arm]));
  const last = new Map<string, { attempt: number; text: string }>();
  for (const file of files) {
    const unit = parseTranscriptName(file.name);
    if (unit === null) {
      continue;
    }
    const key = unitKey(unit);
    const seen = last.get(key);
    if (armOf.has(key) && (seen === undefined || seen.attempt < unit.attempt)) {
      last.set(key, { attempt: unit.attempt, text: file.text });
    }
  }
  const errors = new Map<string, [Omit<ToolErrorCount, 'count'>, number]>();
  const hosts = new Map<string, [Omit<HostCount, 'count'>, number]>();
  let tornLines = 0;
  for (const [key, { text }] of [...last.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const arm = armOf.get(key) ?? 'closed';
    const lines = text.split('\n');
    if (lines.pop() !== '') {
      tornLines += 1;
    }
    for (const [index, line] of lines.entries()) {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        json = undefined;
      }
      if (!anyEvent.safeParse(json).success) {
        throw new Error(`transcript ${key} line ${String(index + 1)} is not a transcript event`);
      }
      const call = toolCall.safeParse(json);
      if (call.success && call.data.name === 'web_fetch') {
        const host = hostOf(call.data.input);
        tally(hosts, JSON.stringify([arm, host]), { arm, host });
      }
      const result = toolResult.safeParse(json);
      if (result.success && result.data.isError) {
        const entry = { arm, tool: result.data.name, code: errorCode(result.data.text) };
        tally(errors, JSON.stringify([arm, entry.tool, entry.code]), entry);
      }
    }
  }
  const armOrder = (arm: ArmName): number => ARM_NAMES.indexOf(arm);
  return {
    found: last.size,
    trials: armOf.size,
    tornLines,
    toolErrors: [...errors.values()]
      .map(([entry, count]) => ({ ...entry, count }))
      .sort(
        (a, b) =>
          armOrder(a.arm) - armOrder(b.arm) ||
          byCountThenName<ToolErrorCount>((e) => `${e.tool} ${e.code}`)(a, b),
      ),
    fetchHosts: [...hosts.values()]
      .map(([entry, count]) => ({ ...entry, count }))
      .sort(
        (a, b) =>
          armOrder(a.arm) - armOrder(b.arm) || byCountThenName<HostCount>((e) => e.host)(a, b),
      ),
  };
}

/**
 * The transcript files of the run in `dir`, sorted by name, or null when the run has no
 * `transcripts` folder.
 */
export function readTranscriptFiles(dir: string): TranscriptFile[] | null {
  const folder = join(dir, RUN_FILES.transcripts);
  if (!existsSync(folder)) {
    return null;
  }
  return readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => ({ name, text: readFileSync(join(folder, name), 'utf8') }));
}
