/**
 * An estimate of how many model tokens `text` costs, never an exact count: there is no offline
 * tokenizer for the model, so every budget built on this is labelled estimated. The rule is pinned:
 * `ceil(p / 2 + (b - p) / 3.5)`, where `b` is the UTF-8 byte length and `p` the number of bytes
 * that are ASCII digits or ASCII punctuation, which tokenize more densely than words. The result
 * is a non-negative integer, zero only for the empty string, and never decreases when text is
 * appended.
 */
export function estimateTokens(text: string): number {
  let bytes = 0;
  let dense = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      bytes += 1;
      if (isDigitOrPunctuation(unit)) {
        dense += 1;
      }
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit < 0xdc00 && isLowSurrogate(text.charCodeAt(i + 1))) {
      bytes += 4;
      i += 1;
    } else {
      // Other BMP characters, and lone surrogates, which UTF-8 encoders write as U+FFFD.
      bytes += 3;
    }
  }
  // p / 2 + (b - p) / 3.5 = (3p + 4b) / 14, kept in integers so the result is exact.
  return Math.ceil((3 * dense + 4 * bytes) / 14);
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit < 0xe000;
}

// ASCII digits 0-9 and the 32 ASCII punctuation characters: ! to /, : to @, [ to `, { to ~.
function isDigitOrPunctuation(unit: number): boolean {
  return (
    (unit >= 0x21 && unit <= 0x40) ||
    (unit >= 0x5b && unit <= 0x60) ||
    (unit >= 0x7b && unit <= 0x7e)
  );
}
