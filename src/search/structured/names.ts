// Corporate suffixes carry no identity: "Apple Inc." and "Apple" name the same company.
const suffixes = new Set([
  'co',
  'company',
  'corp',
  'corporation',
  'inc',
  'incorporated',
  'ltd',
  'plc',
]);

const wordPattern = /[\p{L}\p{N}]+/gu;

/**
 * The words of a name as resolution compares them: lower case, split on anything that is not a
 * letter or digit, with the corporate suffixes inc, corp, co, ltd, plc, company, corporation and
 * incorporated removed. Case and punctuation therefore never decide a match.
 */
export function nameWords(text: string): string[] {
  const words = text.toLowerCase().match(wordPattern) ?? [];
  return words.filter((word) => !suffixes.has(word));
}

/** `nameWords` joined by single spaces: two names are the same name when these are equal. */
export function normalizeName(text: string): string {
  return nameWords(text).join(' ');
}

/**
 * How closely two word lists agree, from 0 (no word shared) to 1 (the same set of words):
 * twice the shared distinct words over the sum of the distinct words of each. Symmetric; 0 when
 * either list is empty.
 */
export function nameScore(a: readonly string[], b: readonly string[]): number {
  const x = new Set(a);
  const y = new Set(b);
  if (x.size === 0 || y.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const word of x) {
    if (y.has(word)) {
      shared += 1;
    }
  }
  return (2 * shared) / (x.size + y.size);
}
