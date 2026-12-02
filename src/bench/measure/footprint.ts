import { renderCompact } from '../../answer/compact.ts';
import { serializeEnvelope } from '../../answer/serialize.ts';
import type { AnswerService } from '../../contracts/service.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { factsInput } from '../../contracts/tools.ts';
import { createRng } from '../../core/rng.ts';
import { estimateTokens } from '../../core/tokens.ts';
import type { ClientTool } from '../../agent/arms.ts';
import { cellName, factCells, labelQuery } from '../tasks/fact-reads.ts';
import type { CompanyFactsFile } from '../tasks/source-files.ts';
import { formatCount, percentile } from './common.ts';

/** One sampled fact question: what Habitat answers with, against the file it was filed in. */
export interface FootprintRow {
  readonly question: string;
  readonly cik: number;
  readonly compactTokens: number;
  readonly envelopeTokens: number;
  readonly sourceTokens: number;
}

/** One company's companyfacts file, the document an agent would otherwise read. */
export interface SourceDocument {
  readonly cik: number;
  readonly name: string;
  readonly bytes: number;
  readonly tokens: number;
}

/** The footprint results. Every token count is the pinned estimator's, not a model's. */
export interface FootprintResults {
  readonly toolDefinitionBytes: number;
  readonly toolDefinitionTokens: number;
  readonly sources: readonly SourceDocument[];
  readonly rows: readonly FootprintRow[];
}

/**
 * The tool definitions as a model is charged for them: each tool's name, description and input
 * schema as JSON, concatenated, the same text `src/mcp/tools-list.test.ts` measures.
 */
export function toolDefinitionText(tools: readonly ClientTool[]): string {
  return tools
    .map((tool) =>
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }),
    )
    .join('');
}

/**
 * Up to `count` fact questions drawn by `seed` from the cells of companies that have a
 * companyfacts file, kept when the index answers them with one fact as most recently reported. For
 * each: the estimated tokens of the compact answer and of the JSON envelope, and of that company's
 * whole companyfacts file.
 */
export function footprintRows(
  reader: StoreReader,
  service: AnswerService,
  files: ReadonlyMap<number, CompanyFactsFile>,
  seed: string,
  count: number,
): FootprintRow[] {
  const cells = createRng(seed)
    .fork('footprint')
    .shuffle(factCells(reader, new Set(files.keys())));
  const sourceTokens = new Map([...files].map(([cik, file]) => [cik, estimateTokens(file.text)]));
  const rows: FootprintRow[] = [];
  for (const cell of cells) {
    if (rows.length >= count) {
      break;
    }
    const answer = service.facts(
      factsInput.parse({
        entities: [String(cell.cik)],
        metrics: [cell.metric.name],
        periods: [labelQuery(cell.label)],
      }),
    );
    if (!answer.ok || answer.value.facts.length !== 1 || answer.value.notFound.length > 0) {
      continue;
    }
    rows.push({
      question: cellName(cell, 'latest'),
      cik: cell.cik,
      compactTokens: estimateTokens(renderCompact(answer.value)),
      envelopeTokens: estimateTokens(serializeEnvelope(answer.value)),
      sourceTokens: sourceTokens.get(cell.cik) ?? 0,
    });
  }
  return rows;
}

/** Each company's file with its size and estimated tokens, in CIK order. */
export function sourceDocuments(
  reader: StoreReader,
  files: ReadonlyMap<number, CompanyFactsFile>,
): SourceDocument[] {
  return [...files.values()]
    .sort((a, b) => a.cik - b.cik)
    .map((file) => ({
      cik: file.cik,
      name:
        reader.entity(
          `sec:cik:${String(file.cik).padStart(10, '0')}` as Parameters<StoreReader['entity']>[0],
        )?.name ?? `CIK ${String(file.cik)}`,
      bytes: file.bytes,
      tokens: estimateTokens(file.text),
    }));
}

function median(values: readonly number[]): number {
  return percentile(values, 0.5);
}

/** The footprint table as Markdown, with the estimator caveat stated. */
export function renderFootprint(results: FootprintResults): string {
  const { rows } = results;
  const compact = rows.map((row) => row.compactTokens);
  const envelope = rows.map((row) => row.envelopeTokens);
  const withTools = rows.map((row) => row.compactTokens + results.toolDefinitionTokens);
  const ratio = rows.map(
    (row) => row.sourceTokens / (row.compactTokens + results.toolDefinitionTokens),
  );
  const lines = [
    'Token counts are estimates from the pinned estimator (src/core/tokens.ts), not model token counts.',
    '',
    '| What an agent reads | Median tokens | Largest |',
    '| --- | ---: | ---: |',
    `| Habitat compact answer (one fact) | ${formatCount(median(compact))} | ${formatCount(Math.max(0, ...compact))} |`,
    `| Habitat JSON envelope (one fact) | ${formatCount(median(envelope))} | ${formatCount(Math.max(0, ...envelope))} |`,
    `| Habitat tool definitions (once per session) | ${formatCount(results.toolDefinitionTokens)} | ${formatCount(results.toolDefinitionTokens)} |`,
    `| Habitat: tool definitions plus one compact answer | ${formatCount(median(withTools))} | ${formatCount(Math.max(0, ...withTools))} |`,
    ...results.sources.map(
      (source) =>
        `| companyfacts JSON of ${source.name} (${formatCount(source.bytes)} bytes) | ${formatCount(source.tokens)} | ${formatCount(source.tokens)} |`,
    ),
    '',
    `${String(rows.length)} fact questions sampled. Median source file over (tool definitions plus ` +
      `compact answer): ${rows.length === 0 ? 'n/a' : `${formatCount(median(ratio))}x`}. The source ` +
      'file is the companyfacts JSON in the blob folder given; cut fixture files are much smaller ' +
      'than the live file an agent would fetch.',
  ];
  return lines.join('\n');
}
