import { estimateTokens } from '../core/tokens.ts';
import { splitSentences } from './sentences.ts';

/** The version of the chunking rules, recorded in every snapshot manifest. */
export const CHUNKER_VERSION = 1;

/** The most estimated tokens a chunk holds, unless one sentence alone is longer. */
export const CHUNK_TOKEN_LIMIT = 350;

/**
 * One search unit cut from a list of paragraphs. `first` and `last` are the 0-based ordinals of
 * the paragraphs it covers, inclusive. A whole chunk holds paragraphs `first..last` joined by
 * `\n`; a partial chunk (`whole` false, `first` equal to `last`) holds consecutive sentences of
 * one paragraph joined by one space. `tokens` is `estimateTokens(text)`.
 */
export interface TextChunk {
  readonly text: string;
  readonly tokens: number;
  readonly first: number;
  readonly last: number;
  readonly whole: boolean;
}

/**
 * Groups paragraphs into chunks in order. Paragraphs are packed greedily, whole, while the joined
 * text stays within `limit` estimated tokens. A paragraph that alone exceeds the limit starts its
 * own chunks and is cut greedily at sentence boundaries (`splitSentences`); a single sentence over
 * the limit stays whole, and is the only way a chunk exceeds it. Every paragraph is covered
 * exactly once and in order: the whole chunks and the joined partial chunks of a paragraph give
 * back its text. No paragraphs give no chunks.
 */
export function chunkParagraphs(
  paragraphs: readonly string[],
  limit: number = CHUNK_TOKEN_LIMIT,
): readonly TextChunk[] {
  const chunks: TextChunk[] = [];
  let open: { text: string; first: number; last: number } | undefined;
  const close = (): void => {
    if (open !== undefined) {
      chunks.push({ ...open, tokens: estimateTokens(open.text), whole: true });
      open = undefined;
    }
  };
  paragraphs.forEach((paragraph, index) => {
    if (open !== undefined) {
      const joined = `${open.text}\n${paragraph}`;
      if (estimateTokens(joined) <= limit) {
        open = { text: joined, first: open.first, last: index };
        return;
      }
      close();
    }
    if (estimateTokens(paragraph) <= limit) {
      open = { text: paragraph, first: index, last: index };
      return;
    }
    const pieces = packSentences(splitSentences(paragraph), limit);
    if (pieces.length === 1) {
      chunks.push(wholeChunk(paragraph, index));
      return;
    }
    for (const piece of pieces) {
      chunks.push({
        text: piece,
        tokens: estimateTokens(piece),
        first: index,
        last: index,
        whole: false,
      });
    }
  });
  close();
  return chunks;
}

function wholeChunk(text: string, index: number): TextChunk {
  return { text, tokens: estimateTokens(text), first: index, last: index, whole: true };
}

function packSentences(sentences: readonly string[], limit: number): readonly string[] {
  const pieces: string[] = [];
  for (const sentence of sentences) {
    const last = pieces.at(-1);
    const joined = `${last ?? ''} ${sentence}`;
    if (last !== undefined && estimateTokens(joined) <= limit) {
      pieces[pieces.length - 1] = joined;
    } else {
      pieces.push(sentence);
    }
  }
  return pieces;
}
