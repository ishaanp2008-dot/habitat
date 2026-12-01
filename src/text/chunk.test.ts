import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../core/tokens.ts';
import { ecfrFixture } from '../../test/fixtures/ecfr/load.ts';
import { parseSectionXml } from '../sources/ecfr/parse-xml.ts';
import { CHUNK_TOKEN_LIMIT, chunkParagraphs, type TextChunk } from './chunk.ts';
import { splitSentences } from './sentences.ts';

// Rebuilds the paragraphs from the chunks: whole chunks split on newlines, the partial chunks of
// one paragraph joined with one space.
function rebuild(chunks: readonly TextChunk[]): string[] {
  const out: string[] = [];
  let partialOf: number | undefined;
  for (const chunk of chunks) {
    if (chunk.whole) {
      out.push(...chunk.text.split('\n'));
      partialOf = undefined;
    } else if (partialOf === chunk.first) {
      out[out.length - 1] = `${out[out.length - 1] ?? ''} ${chunk.text}`;
    } else {
      out.push(chunk.text);
      partialOf = chunk.first;
    }
  }
  return out;
}

function checkLaws(paragraphs: readonly string[], limit: number): void {
  const chunks = chunkParagraphs(paragraphs, limit);
  expect(rebuild(chunks)).toEqual(paragraphs);
  let next = 0;
  for (const [i, chunk] of chunks.entries()) {
    const continues =
      !chunk.whole &&
      i > 0 &&
      chunks[i - 1]?.whole === false &&
      chunks[i - 1]?.first === chunk.first;
    expect(chunk.first).toBe(continues ? next - 1 : next);
    expect(chunk.last).toBeGreaterThanOrEqual(chunk.first);
    next = chunk.last + 1;
    expect(chunk.tokens).toBe(estimateTokens(chunk.text));
    if (chunk.tokens > limit) {
      expect(splitSentences(chunk.text)).toHaveLength(1);
    }
    if (!chunk.whole) {
      expect(chunk.first).toBe(chunk.last);
      expect(estimateTokens(paragraphs[chunk.first] ?? '')).toBeGreaterThan(limit);
    }
    // Greedy packing: a chunk closes only when the next sentence or paragraph would not fit.
    const previous = chunks[i - 1];
    if (previous !== undefined && continues) {
      const sentence = splitSentences(chunk.text)[0] ?? '';
      expect(estimateTokens(`${previous.text} ${sentence}`)).toBeGreaterThan(limit);
    }
    if (previous?.whole === true && chunk.whole) {
      const paragraph = chunk.text.split('\n')[0] ?? '';
      expect(estimateTokens(`${previous.text}\n${paragraph}`)).toBeGreaterThan(limit);
    }
  }
  expect(next).toBe(paragraphs.length);
}

const sentence = fc
  .tuple(
    fc.constantFrom('The', 'A', 'Each', '(a)', '(1)'),
    fc.array(
      fc.constantFrom(
        'creditor',
        'shall',
        'under',
        '12 CFR 1026.43(c)',
        'U.S.C.',
        'loan',
        '$10,000',
      ),
      { minLength: 1, maxLength: 25 },
    ),
  )
  .map(([first, rest]) => `${first} ${rest.join(' ')}.`);
const canonicalParagraph = fc
  .array(sentence, { minLength: 1, maxLength: 12 })
  .map((s) => s.join(' '));

describe('chunkParagraphs', () => {
  it('gives no chunks for no paragraphs', () => {
    expect(chunkParagraphs([])).toEqual([]);
  });

  it('packs short paragraphs whole and in order, never past the limit', () => {
    // Each paragraph is 3 estimated tokens and any two joined are 6, so the limit fits two.
    expect(chunkParagraphs(['aaaa bbbb', 'cccc dddd', 'eeee ffff'], 6)).toEqual([
      { text: 'aaaa bbbb\ncccc dddd', tokens: 6, first: 0, last: 1, whole: true },
      { text: 'eeee ffff', tokens: 3, first: 2, last: 2, whole: true },
    ]);
  });

  it('cuts only a paragraph that alone is over the limit, at sentence boundaries', () => {
    const long = 'First sentence here. Second sentence here. Third sentence here.';
    const chunks = chunkParagraphs(['Short.', long, 'Tail.'], 10);
    expect(chunks.map((chunk) => [chunk.text, chunk.whole])).toEqual([
      ['Short.', true],
      ['First sentence here.', false],
      ['Second sentence here.', false],
      ['Third sentence here.', false],
      ['Tail.', true],
    ]);
    expect(chunks.filter((chunk) => !chunk.whole).every((chunk) => chunk.first === 1)).toBe(true);
  });

  it('packs the sentences of a cut paragraph greedily, as many to a piece as fit', () => {
    // 6, 6 and 5 estimated tokens; the first two joined are 11 and all three 16.
    const long = 'Alpha beta gamma. Delta epsilon zeta. Eta theta iota.';
    expect(chunkParagraphs([long], 14).map((chunk) => [chunk.text, chunk.tokens])).toEqual([
      ['Alpha beta gamma. Delta epsilon zeta.', 11],
      ['Eta theta iota.', 5],
    ]);
  });

  it('keeps a single sentence over the limit whole, the only way a chunk exceeds it', () => {
    const sentenceOver = `The creditor ${'shall '.repeat(40)}pay.`;
    const chunks = chunkParagraphs([sentenceOver], 20);
    expect(chunks).toEqual([
      { text: sentenceOver, tokens: estimateTokens(sentenceOver), first: 0, last: 0, whole: true },
    ]);
  });

  it('covers every paragraph exactly once, in order, within the limit (property)', () => {
    fc.assert(
      fc.property(
        fc.array(canonicalParagraph, { maxLength: 12 }),
        fc.integer({ min: 5, max: 400 }),
        (paragraphs, limit) => {
          checkLaws(paragraphs, limit);
        },
      ),
    );
  });

  it('covers every paragraph of a real section exactly once within 350 estimated tokens', () => {
    const parsed = parseSectionXml(
      ecfrFixture('section-31-1010.100-2026-11-01.xml').bytes,
      '1010.100',
    );
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    checkLaws(parsed.value.paragraphs, CHUNK_TOKEN_LIMIT);
    const chunks = chunkParagraphs(parsed.value.paragraphs);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((chunk) => chunk.tokens))).toBeLessThanOrEqual(CHUNK_TOKEN_LIMIT);
  });
});
