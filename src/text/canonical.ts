/**
 * The canonical form of one line of source text: every run of whitespace (including no-break
 * spaces and other Unicode spaces) becomes one space, leading and trailing whitespace is removed,
 * and the result is in Unicode normalization form NFC. The result never contains a line break,
 * so lines joined by `\n` can be split apart again. The function is idempotent.
 */
export function canonicalLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().normalize('NFC');
}
