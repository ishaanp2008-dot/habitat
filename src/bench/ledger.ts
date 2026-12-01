import { z } from 'zod';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import { appendLogLine, readLogFile } from './records.ts';

/** One line of a run's spend ledger: what one settled response of one unit cost. */
export interface SpendEntry {
  /** The unit's key, as `unitKey` writes it. */
  readonly unit: string;
  readonly microUsd: number;
}

const spendEntrySchema = z.strictObject({
  unit: z.string().min(1),
  microUsd: z.int().min(0),
});

/** The text of one ledger line, ending in `\n`. */
export function spendLine(entry: SpendEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

function badLedger(message: string): HabitatError {
  return { code: ErrorCode.E_BAD_INPUT, message: `spend ledger: ${message}` };
}

/**
 * The total of every entry in ledger text made of complete lines. Fails with `E_BAD_INPUT` on a
 * line that is not a valid entry, or a total that is not a safe integer.
 */
export function parseSpendLedger(text: string): Result<number, HabitatError> {
  const lines = text.split('\n');
  lines.pop();
  let total = 0;
  for (const [index, line] of lines.entries()) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return err(badLedger(`line ${String(index + 1)} is not JSON`));
    }
    const parsed = spendEntrySchema.safeParse(json);
    if (!parsed.success) {
      return err(badLedger(`line ${String(index + 1)} is not a spend entry`));
    }
    total += parsed.data.microUsd;
  }
  if (!Number.isSafeInteger(total)) {
    return err(badLedger('the total is too large'));
  }
  return ok(total);
}

/**
 * The total spend recorded in a ledger file, after cutting off a torn last line (a response whose
 * entry was being written when the process stopped). A missing file has spent nothing.
 */
export function readSpendLedger(path: string): Result<number, HabitatError> {
  return parseSpendLedger(readLogFile(path));
}

/** Appends one entry as a single synchronous write. */
export function appendSpend(path: string, entry: SpendEntry): void {
  appendLogLine(path, spendLine(entry));
}
