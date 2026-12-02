import { createAnswerService } from '../answer/service.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import type { StoreReader } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import { codeMismatch } from '../cli/compose.ts';
import { snapshotFileError } from '../cli/snapshot-file.ts';
import { openSnapshot } from '../store/snapshot.ts';

/** A snapshot opened read-only for benchmark commands, with its reader and answer service. */
export interface BenchSnapshot {
  readonly path: string;
  readonly reader: StoreReader;
  readonly service: AnswerService;
  readonly close: () => void;
}

/**
 * Opens a snapshot file read-only with a lexical-only answer service, after the checks
 * `habitat serve` makes: the file exists, is SQLite, and was built by this code. Fails with the
 * same errors serve gives.
 */
export function openBenchSnapshot(path: string): Result<BenchSnapshot, HabitatError> {
  const problem = snapshotFileError(path);
  if (problem !== undefined) {
    return err(problem);
  }
  const opened = openSnapshot(path);
  if (!opened.ok) {
    return opened;
  }
  const file = opened.value;
  const refused = codeMismatch(file.snapshot().manifest);
  if (refused !== undefined) {
    file.close();
    return err(refused);
  }
  return ok({
    path,
    reader: file,
    service: createAnswerService(file, { embedder: null }),
    close: () => {
      file.close();
    },
  });
}
