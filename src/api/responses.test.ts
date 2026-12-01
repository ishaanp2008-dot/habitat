import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../contracts/errors.ts';
import { internalProblem, problem, statusOf } from './responses.ts';

describe('statusOf', () => {
  it('input the caller can fix is 400, a missing record or snapshot is 404, the rest 500', () => {
    expect(statusOf(ErrorCode.E_BAD_INPUT)).toBe(400);
    expect(statusOf(ErrorCode.E_CAP_EXCEEDED)).toBe(400);
    expect(statusOf(ErrorCode.E_BAD_CURSOR)).toBe(400);
    expect(statusOf(ErrorCode.E_NO_SUCH_RECORD)).toBe(404);
    expect(statusOf(ErrorCode.E_SNAPSHOT_NOT_FOUND)).toBe(404);
    expect(statusOf(ErrorCode.E_STORE)).toBe(500);
    expect(statusOf(ErrorCode.E_SNAPSHOT_INVALID)).toBe(500);
  });
});

describe('problem', () => {
  it('writes an RFC 9457 document whose detail starts with the code', () => {
    const doc = problem({ code: ErrorCode.E_BAD_CURSOR, message: 'start the page again' });
    expect(doc.status).toBe(400);
    expect(JSON.parse(doc.body)).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'E_BAD_CURSOR',
      detail: 'E_BAD_CURSOR: start the page again',
    });
  });

  it('replaces the message of any 5xx so no server detail leaks, and keeps the code', () => {
    for (const code of [ErrorCode.E_STORE, ErrorCode.E_SNAPSHOT_INVALID]) {
      const doc = problem({ code, message: 'C:\\data\\x.habitat: SQLITE_CORRUPT' });
      expect(doc.body).not.toContain('SQLITE');
      expect(doc.body).not.toContain('x.habitat');
      expect(JSON.parse(doc.body)).toMatchObject({ status: 500, code });
    }
  });

  it('the internal problem keeps E_STORE but does not claim the snapshot failed', () => {
    const doc = internalProblem();
    expect(doc.status).toBe(500);
    expect(JSON.parse(doc.body)).toMatchObject({
      code: ErrorCode.E_STORE,
      detail: 'E_STORE: the server could not answer this request',
    });
  });

  it('an explicit status overrides the status of its code', () => {
    const doc = problem({ code: ErrorCode.E_BAD_INPUT, message: 'no such route' }, 404);
    expect(JSON.parse(doc.body)).toMatchObject({ status: 404, title: 'Not Found' });
  });
});
