/** A successful outcome carrying `value`. */
export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

/** A failed outcome carrying `error`. */
export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

/**
 * The outcome of an operation that can fail in an expected way. Narrow on `ok` to reach the value
 * or the error; expected failures are returned, never thrown.
 */
export type Result<T, E> = Ok<T> | Err<E>;

/** Wraps `value` as a success. */
export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

/** Wraps `error` as a failure. */
export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

/** Applies `f` to a success value. A failure is returned unchanged and `f` is not called. */
export function map<T, U, E>(result: Result<T, E>, f: (value: T) => U): Result<U, E> {
  return result.ok ? ok(f(result.value)) : result;
}

/**
 * Chains a step that can itself fail. A failure is returned unchanged and `f` is not called, so
 * the first failure in a chain is the one reported.
 */
export function andThen<T, U, E, F>(
  result: Result<T, E>,
  f: (value: T) => Result<U, F>,
): Result<U, E | F> {
  return result.ok ? f(result.value) : result;
}

/** Returns the success value, or `fallback` on failure. */
export function unwrapOr<T, U>(result: Result<T, unknown>, fallback: U): T | U {
  return result.ok ? result.value : fallback;
}
