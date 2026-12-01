import type { HabitatError } from '../../contracts/errors.ts';
import { err, ok, type Result } from '../../core/result.ts';

/** An `E_SOURCE_SHAPE` error naming the document and the path within it that failed. */
export function shapeError(document: string, path: string, problem: string): HabitatError {
  return {
    code: 'E_SOURCE_SHAPE',
    message: `${document} at ${path}: ${problem}. Nothing from this response is ingested until the parser accepts its shape.`,
  };
}

/**
 * Thrown by the parsers' internal readers and turned into an `E_SOURCE_SHAPE` value by
 * `readShape`, so the readers can stay linear. It never escapes a parser's public function.
 */
export class ShapeFailure extends Error {
  readonly path: string;
  readonly problem: string;

  constructor(path: string, problem: string) {
    super(`${path}: ${problem}`);
    this.path = path;
    this.problem = problem;
  }
}

/** Runs `read`, returning a `ShapeFailure` it throws as an `E_SOURCE_SHAPE` error. Rethrows anything else. */
export function readShape<T>(document: string, read: () => T): Result<T, HabitatError> {
  try {
    return ok(read());
  } catch (failure) {
    if (failure instanceof ShapeFailure) {
      return err(shapeError(document, failure.path, failure.problem));
    }
    throw failure;
  }
}
