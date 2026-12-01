import { describe, expect, it } from 'vitest';
import { COVERAGE_CODES, ErrorCode, IN_COVERAGE_CODES, notFoundFamily } from './errors.ts';

describe('error codes', () => {
  it('are their own names, so a code read from a response maps back to one constant', () => {
    for (const [name, code] of Object.entries(ErrorCode)) {
      expect(code).toBe(name);
      expect(code).toMatch(/^E_[A-Z0-9_]+$/);
    }
  });

  it('include the codes for a regressed eCFR versions list and a provider spending limit', () => {
    const codes: readonly string[] = Object.values(ErrorCode);
    expect(codes).toContain('E_ECFR_LIST_REGRESSED');
    expect(codes).toContain('E_SPEND_LIMIT');
  });
});

describe('not-found codes', () => {
  it('belong to exactly one family', () => {
    const coverage: readonly string[] = COVERAGE_CODES;
    expect(IN_COVERAGE_CODES.filter((code) => coverage.includes(code))).toEqual([]);
    expect(new Set([...COVERAGE_CODES, ...IN_COVERAGE_CODES]).size).toBe(9);
  });

  it('report the family their list puts them in', () => {
    for (const code of COVERAGE_CODES) {
      expect(notFoundFamily(code)).toBe('coverage');
    }
    for (const code of IN_COVERAGE_CODES) {
      expect(notFoundFamily(code)).toBe('in_coverage');
    }
  });
});
