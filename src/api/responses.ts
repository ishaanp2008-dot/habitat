import { ErrorCode, type HabitatError } from '../contracts/errors.ts';

/**
 * Headers on every response the API writes, errors and 304s included. The API serves JSON to
 * programs, so nothing it returns may be framed, sniffed as another type or run as a page.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

/** `Cache-Control` for every response that must not be stored: errors, status and health. */
export const NO_STORE = 'no-store';

/** The media type of every error body (RFC 9457). */
export const PROBLEM_TYPE = 'application/problem+json';

/** Every status the API writes an error with. */
export type ProblemStatus = 400 | 403 | 404 | 405 | 500;

const titles: Readonly<Record<ProblemStatus, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  500: 'Internal Server Error',
};

/**
 * The HTTP status of an error code returned by the answer service or by input validation. Input
 * the caller can fix is 400, a missing record or snapshot is 404, and every failure of the server
 * or its data is 500.
 */
export function statusOf(code: ErrorCode): 400 | 404 | 500 {
  switch (code) {
    case ErrorCode.E_BAD_INPUT:
    case ErrorCode.E_CAP_EXCEEDED:
    case ErrorCode.E_BAD_CITATION:
    case ErrorCode.E_BAD_CURSOR:
    case ErrorCode.E_SNAPSHOT_AMBIGUOUS:
      return 400;
    case ErrorCode.E_NO_SUCH_RECORD:
    case ErrorCode.E_SNAPSHOT_NOT_FOUND:
      return 404;
    case ErrorCode.E_SNAPSHOT_INVALID:
    case ErrorCode.E_SNAPSHOT_CODE_MISMATCH:
    case ErrorCode.E_STORE:
    case ErrorCode.E_SOURCE_SHAPE:
    case ErrorCode.E_HTTP_STATUS:
    case ErrorCode.E_HTTP_TOO_LARGE:
    case ErrorCode.E_HTTP_NETWORK:
    case ErrorCode.E_OFFLINE_MISS:
    case ErrorCode.E_SEC_UA:
    case ErrorCode.E_SEC_FILING_CONFLICT:
    case ErrorCode.E_SEC_ACCESSION_MISSING:
    case ErrorCode.E_SEC_FISCAL_VARIES:
    case ErrorCode.E_ECFR_IMPORT_IN_PROGRESS:
    case ErrorCode.E_ECFR_INCOMPLETE_CHAIN:
    case ErrorCode.E_ECFR_LIST_REGRESSED:
    case ErrorCode.E_BUDGET_CAP:
    case ErrorCode.E_SPEND_LIMIT:
    case ErrorCode.E_MODEL:
      return 500;
  }
}

/** A problem document ready to write: its status and its serialized body. */
export interface Problem {
  readonly status: ProblemStatus;
  readonly body: string;
}

const INTERNAL_MESSAGE = 'the server could not answer this request';

function render(code: ErrorCode, status: ProblemStatus, message: string): Problem {
  // Many service messages already begin with their code; the detail names it once.
  const detail = message.startsWith(`${code}:`) ? message : `${code}: ${message}`;
  const body = JSON.stringify({ type: 'about:blank', title: titles[status], status, code, detail });
  return { status, body };
}

/**
 * The `application/problem+json` body for `error`, at `status` (by default the status of its
 * code). `detail` starts with the code. For a 5xx status the service's message is replaced by a
 * fixed sentence, so no path, SQL or stack text from the server reaches the client; the code is
 * kept.
 */
export function problem(
  error: HabitatError,
  status: ProblemStatus = statusOf(error.code),
): Problem {
  const message =
    status < 500
      ? error.message
      : error.code === ErrorCode.E_STORE
        ? 'the snapshot could not be read'
        : INTERNAL_MESSAGE;
  return render(error.code, status, message);
}

/**
 * The 500 problem for a failure of the server's own code, such as a handler that threw. Its code
 * is `E_STORE`, because the contracts have no internal-error code, but its detail says only that
 * the server could not answer, never that the snapshot could not be read.
 */
export function internalProblem(): Problem {
  return render(ErrorCode.E_STORE, 500, INTERNAL_MESSAGE);
}

/** The headers of a problem response: its media type, `no-store` and the security headers. */
export function problemHeaders(): Record<string, string> {
  return { ...SECURITY_HEADERS, 'cache-control': NO_STORE, 'content-type': PROBLEM_TYPE };
}

/** A problem document as a fetch `Response`. */
export function problemResponse(
  error: HabitatError,
  status?: ProblemStatus,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const doc = problem(error, status);
  return new Response(doc.body, {
    status: doc.status,
    headers: { ...problemHeaders(), ...extraHeaders },
  });
}

/** `internalProblem()` as a fetch `Response`. */
export function internalProblemResponse(): Response {
  const doc = internalProblem();
  return new Response(doc.body, { status: doc.status, headers: problemHeaders() });
}
