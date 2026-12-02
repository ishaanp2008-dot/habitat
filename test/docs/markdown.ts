import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The repository root. */
export const repoRoot = join(import.meta.dirname, '../..');

/** The Markdown documents the documentation tests read, relative to the repository root. */
export const DOC_FILES = [
  'README.md',
  'DESIGN.md',
  'docs/ARCHITECTURE.md',
  'docs/BENCHMARK.md',
  'docs/LIMITS.md',
  'docs/MEASUREMENTS.md',
  'docs/REFERENCE.md',
] as const;

/** A file of the repository as text, with line endings normalized to `\n`. */
export function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), 'utf8').replace(/\r\n/g, '\n');
}

/** Text with every run of whitespace as one space, so wrapped prose compares as one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The body of the level-two section headed `heading`: everything after its `## ` line up to the
 * next level-two heading or the end. Throws when the document has no such section.
 */
export function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`## ${heading}`);
  if (start === -1) {
    throw new Error(`no section "## ${heading}"`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** A fenced code block: its language tag and its text. */
export interface Fence {
  readonly lang: string;
  readonly text: string;
}

const fencePattern = /^[ \t]*```([a-z]*)[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;

/** Every fenced code block of a document, in order. */
export function fences(text: string): Fence[] {
  return [...text.matchAll(fencePattern)].map((match) => ({
    lang: match[1] ?? '',
    text: match[2] ?? '',
  }));
}

/** A document with its fenced code blocks removed. */
export function withoutFences(text: string): string {
  return text.replace(fencePattern, '');
}

/** The text of every inline code span outside fenced blocks, in order. */
export function inlineCode(text: string): string[] {
  return [...withoutFences(text).matchAll(/`([^`\n]+)`/g)].map((match) => match[1] ?? '');
}

function isTableLine(line: string): boolean {
  return line.trimStart().startsWith('|');
}

/**
 * The rows of every table in `text` as lists of trimmed cells, with the separator rows (`| --- |`)
 * left out. Header rows are kept. Fenced blocks are read too, since a command prints its tables in
 * the same form.
 */
export function tableRows(text: string): string[][] {
  return text
    .split('\n')
    .filter(isTableLine)
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim()),
    )
    .filter((cells) => !cells.every((cell) => /^:?-+:?$/.test(cell)));
}

/** A document's prose: no fenced blocks, no tables and no inline code spans. */
export function prose(text: string): string {
  return withoutFences(text)
    .split('\n')
    .filter((line) => !isTableLine(line))
    .join('\n')
    .replace(/`[^`\n]+`/g, ' ');
}

const numberPattern = /\d+(?:,\d{3})*(?:\.\d+)?/g;

/** Every number written in `text`, as written: digits, with thousands separators and decimals. */
export function numbersIn(text: string): string[] {
  return text.match(numberPattern) ?? [];
}

const quotedBlockPattern =
  /<!-- prettier-ignore-start -->\n\n([\s\S]*?)<!-- prettier-ignore-end -->/g;

/**
 * The blocks of command output a document quotes as Markdown, in order: the text between a
 * `prettier-ignore-start` comment and the next `prettier-ignore-end`, which the formatter leaves
 * as the command printed it.
 */
export function quotedBlocks(text: string): string[] {
  return [...text.matchAll(quotedBlockPattern)].map((match) => match[1] ?? '');
}

/** A document with its quoted blocks removed. */
export function withoutQuotedBlocks(text: string): string {
  return text.replace(quotedBlockPattern, '');
}
