import { ABBREVIATIONS } from './abbreviations.ts';

const closingQuotes = new Set(['"', '”', '’']);
const whitespace = new Set([' ', '\t', '\n', '\r']);

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && ((char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z'));
}

function isUpperAscii(char: string | undefined): boolean {
  return char !== undefined && char >= 'A' && char <= 'Z';
}

// The text before the mark at `end` ends with a listed abbreviation that stands as a whole word.
function endsWithAbbreviation(text: string, end: number): boolean {
  return ABBREVIATIONS.some((entry) => {
    const start = end - entry.length;
    return start >= 0 && text.startsWith(entry, start) && !isAsciiLetter(text[start - 1]);
  });
}

// `U.S.`, `Pub. L.` and `Robert T. Stafford` all end with one capital letter standing alone.
function endsWithSingleCapital(text: string, end: number): boolean {
  return isUpperAscii(text[end - 1]) && !isAsciiLetter(text[end - 2]);
}

/**
 * Splits text into sentences without any locale data, so the result is the same on every
 * runtime. A boundary is a `.`, `?` or `!`, optionally followed by closing quotes, then
 * whitespace, then an upper-case ASCII letter or `(`. There is no boundary while a parenthesis is
 * open, after a word in `ABBREVIATIONS`, or after a single capital letter. So citations such as
 * `12 CFR 1026.43(c)(2)`, `26 U.S.C. 501(c)(3)` and `Pub. L. 107-56`, and numbers such as `1.5`,
 * are never split.
 *
 * Each sentence is the text between two boundaries with the whitespace at the boundary removed;
 * nothing else is changed. For text with single spaces and no leading or trailing whitespace,
 * joining the sentences with one space gives back the input exactly. Empty text has no sentences.
 */
export function splitSentences(text: string): readonly string[] {
  const sentences: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth = Math.max(0, depth - 1);
    } else if ((char === '.' || char === '?' || char === '!') && depth === 0) {
      let end = i + 1;
      while (end < text.length && closingQuotes.has(text.charAt(end))) {
        end += 1;
      }
      let next = end;
      while (next < text.length && whitespace.has(text.charAt(next))) {
        next += 1;
      }
      const opensSentence = isUpperAscii(text[next]) || text[next] === '(';
      if (
        next > end &&
        opensSentence &&
        !endsWithAbbreviation(text, i) &&
        !endsWithSingleCapital(text, i)
      ) {
        sentences.push(text.slice(start, end));
        start = next;
        i = next - 1;
      }
    }
  }
  if (start < text.length) {
    sentences.push(text.slice(start));
  }
  return sentences;
}
