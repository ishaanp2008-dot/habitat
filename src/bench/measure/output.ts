import { join } from 'node:path';
import { EXIT_OK, resolvePath, type CliIo } from '../../cli/command.ts';
import { formatJson, writeFileAtomic } from '../json-file.ts';
import { machineLine, type MeasurementRecord } from './common.ts';

/**
 * Writes a measurement record as JSON to `out`, or to `bench/results/<measurement>.json` under the
 * working directory when `out` is undefined, and returns the path written.
 */
export function writeRecord<S, R>(
  io: Pick<CliIo, 'cwd'>,
  out: string | undefined,
  record: MeasurementRecord<S, R>,
): string {
  const path = resolvePath(io, out ?? join('bench', 'results', `${record.measurement}.json`));
  writeFileAtomic(path, formatJson(record));
  return path;
}

/** Prints a measurement's table, the machine line and where the record went; returns `EXIT_OK`. */
export function printMeasurement<S, R>(
  io: Pick<CliIo, 'stdout'>,
  table: string,
  record: MeasurementRecord<S, R>,
  path: string,
): number {
  io.stdout(`${table}\n\n${machineLine(record.machine, record.snapshot)}\nwrote ${path}\n`);
  return EXIT_OK;
}
