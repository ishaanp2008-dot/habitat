import { join } from 'node:path';
import { EXIT_OK, reportError, resolvePath, type CliIo } from '../../cli/command.ts';
import { formatJson, writeFileAtomic } from '../json-file.ts';
import { machineLine, type MeasurementRecord } from './common.ts';

/**
 * Prints a measurement's table and the machine line, then writes the record as JSON to `out`, or to
 * `bench/results/<measurement>.json` under the working directory when `out` is undefined. Returns
 * `EXIT_OK` after printing where the record went, or reports why the path cannot be written and
 * returns `EXIT_FAILURE`; the table is printed either way, so a long measurement is never lost.
 */
export function finishMeasurement<S, R>(
  io: Pick<CliIo, 'cwd' | 'stdout' | 'stderr'>,
  out: string | undefined,
  table: string,
  record: MeasurementRecord<S, R>,
): number {
  io.stdout(`${table}\n\n${machineLine(record.machine, record.snapshot)}\n`);
  const path = resolvePath(io, out ?? join('bench', 'results', `${record.measurement}.json`));
  const written = writeFileAtomic(path, formatJson(record));
  if (!written.ok) {
    return reportError(io, written.error);
  }
  io.stdout(`wrote ${path}\n`);
  return EXIT_OK;
}
