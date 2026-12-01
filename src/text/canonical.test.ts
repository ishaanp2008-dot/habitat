import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalLine } from './canonical.ts';

describe('canonicalLine', () => {
  it('collapses whitespace runs, no-break spaces and line breaks to one space and trims', () => {
    expect(canonicalLine('  (a)  Scope.\n\t This\r\nsection  ')).toBe('(a) Scope. This section');
  });

  it('composes to NFC, so one text has one spelling', () => {
    expect(canonicalLine('Régulation')).toBe('Régulation');
  });

  it('is idempotent and never leaves a line break or an outer space', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 40 }), (text) => {
        const once = canonicalLine(text);
        expect(canonicalLine(once)).toBe(once);
        expect(once).not.toMatch(/\n|^\s|\s$|\s\s/u);
      }),
    );
  });
});
