import { roundScore } from '../score.ts';

const FLOAT_BYTES = 4;

/**
 * The bytes stored for one vector: each float as IEEE 754 single precision, little-endian, on any
 * host. `unpackVector` reads them back to the same floats.
 */
export function packVector(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * FLOAT_BYTES);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i++) {
    view.setFloat32(i * FLOAT_BYTES, vector[i] ?? 0, true);
  }
  return bytes;
}

/**
 * Reads a vector written by `packVector` into a new array that does not share memory with
 * `bytes`. Throws a RangeError when the length is not a positive multiple of four.
 */
export function unpackVector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength === 0 || bytes.byteLength % FLOAT_BYTES !== 0) {
    throw new RangeError(
      `vector blob length must be a positive multiple of 4: ${String(bytes.byteLength)}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(bytes.byteLength / FLOAT_BYTES);
  for (let i = 0; i < vector.length; i++) {
    vector[i] = view.getFloat32(i * FLOAT_BYTES, true);
  }
  return vector;
}

/** One row of a vector scan: its index in the matrix and its dot product with the query. */
export interface VectorHit {
  readonly row: number;
  /** The dot product rounded to six decimals; the cosine when both vectors have unit length. */
  readonly score: number;
}

function before(a: VectorHit, b: VectorHit): boolean {
  return a.score > b.score || (a.score === b.score && a.row < b.row);
}

/**
 * Exact top-k search. `matrix` holds the rows back to back, `dim` floats each. The scan covers
 * every row, or only the rows listed in `candidates`. The result holds at most `k` hits ordered by
 * score rounded to six decimals, descending, then by row, ascending: the same hits in the same
 * order as sorting every scanned row, whatever the order of `candidates`. Throws a RangeError when
 * the shapes disagree, `k` is not a non-negative integer, a candidate is out of range or repeated,
 * or a scanned row's dot product with the query is NaN or infinite, which no order can rank.
 */
export function topK(
  matrix: Float32Array,
  dim: number,
  query: Float32Array,
  k: number,
  candidates?: readonly number[],
): VectorHit[] {
  if (!Number.isSafeInteger(dim) || dim < 1 || matrix.length % dim !== 0) {
    throw new RangeError(`matrix of ${String(matrix.length)} floats is not rows of ${String(dim)}`);
  }
  if (query.length !== dim) {
    throw new RangeError(`query has ${String(query.length)} floats, rows have ${String(dim)}`);
  }
  if (!Number.isSafeInteger(k) || k < 0) {
    throw new RangeError(`k must be a non-negative integer: ${String(k)}`);
  }
  const rowCount = matrix.length / dim;
  const rows = candidates ?? null;
  if (rows !== null) {
    const seen = new Uint8Array(rowCount);
    for (const row of rows) {
      if (!Number.isSafeInteger(row) || row < 0 || row >= rowCount || seen[row] === 1) {
        throw new RangeError(`candidate row ${String(row)} is out of range or repeated`);
      }
      seen[row] = 1;
    }
  }
  const scanned = rows === null ? rowCount : rows.length;
  const best: VectorHit[] = [];
  for (let i = 0; i < scanned; i++) {
    const row = rows === null ? i : (rows[i] ?? 0);
    const offset = row * dim;
    let sum = 0;
    for (let j = 0; j < dim; j++) {
      sum += (query[j] ?? 0) * (matrix[offset + j] ?? 0);
    }
    if (!Number.isFinite(sum)) {
      throw new RangeError(`row ${String(row)} has a non-finite score against the query`);
    }
    const hit = { row, score: roundScore(sum) };
    const last = best[best.length - 1];
    if (best.length === k && (last === undefined || !before(hit, last))) {
      continue;
    }
    let at = best.length;
    for (let prev = best[at - 1]; prev !== undefined && before(hit, prev); prev = best[at - 1]) {
      at--;
    }
    best.splice(at, 0, hit);
    if (best.length > k) {
      best.pop();
    }
  }
  return best;
}
