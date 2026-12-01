import type { HabitatError } from '../../contracts/errors.ts';
import type { RecordId } from '../../contracts/ids.ts';
import type { Draft, PassageDraft } from '../../contracts/records.ts';
import type { Fetched, NormalizedUnit, PlanItem, SourceAdapter } from '../../contracts/source.ts';
import type { ChunkDraft } from '../../contracts/store.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { sectionPath } from './keys.ts';
import { normalizePart, partFloor } from './normalize-part.ts';
import { normalizeSection } from './normalize-section.ts';
import { parseTitles, parseVersions } from './parse-json.ts';
import { parseSectionXml } from './parse-xml.ts';
import { currentVersions, ECFR_API, planEcfr, TITLES_URL, type EcfrConfig } from './plan.ts';
import type { EcfrParsed, SectionText, TitlesList, VersionRow, VersionsList } from './types.ts';

/** Bumped whenever the same eCFR bytes would normalize to different records. */
export const ECFR_NORMALIZER_VERSION = 1;

/** What the adapter needs from outside: the record id of a passage draft, from the store's encoder. */
export interface EcfrAdapterDeps {
  passageId(draft: PassageDraft): RecordId;
}

const versionsPattern = /^\/versions\/title-([1-9]\d*)\.json\?part=([1-9]\d*)$/;
const sectionPattern =
  /^\/full\/(\d{4}-\d{2}-\d{2})\/title-([1-9]\d*)\.xml\?part=([1-9]\d*)&section=([^&]+)$/;

function parseItem(item: PlanItem, bytes: Uint8Array): Result<EcfrParsed, HabitatError> {
  if (item.url === TITLES_URL) {
    return parseTitles(bytes);
  }
  const rest = item.url.startsWith(ECFR_API) ? item.url.slice(ECFR_API.length) : '';
  const versions = versionsPattern.exec(rest);
  if (versions !== null) {
    const list = parseVersions(bytes);
    if (
      list.ok &&
      `${String(list.value.title)}:${String(list.value.part)}` !==
        `${versions[1] ?? ''}:${versions[2] ?? ''}`
    ) {
      return err({
        code: 'E_SOURCE_SHAPE',
        message: `${item.url}: the versions list is for another part.`,
      });
    }
    return list;
  }
  const section = sectionPattern.exec(rest);
  if (section !== null) {
    let identifier: string;
    try {
      identifier = decodeURIComponent(section[4] ?? '');
    } catch {
      return err({
        code: 'E_BAD_INPUT',
        message: `${item.url}: the section is not a valid percent-encoded value.`,
      });
    }
    return parseSectionXml(bytes, identifier);
  }
  return err({
    code: 'E_BAD_INPUT',
    message: `${item.url} is not an eCFR URL this adapter plans.`,
  });
}

function sectionRows(
  fetched: readonly Fetched<EcfrParsed>[],
  unit: string,
): { list: VersionsList; rows: readonly VersionRow[] } | undefined {
  const parts = new Map<string, { title: number; part: number }>();
  for (const { parsed } of fetched) {
    if (parsed.kind === 'versions') {
      parts.set(`${String(parsed.title)}:${String(parsed.part)}`, parsed);
    }
  }
  for (const part of parts.values()) {
    const list = currentVersions(fetched, part);
    const rows = list?.rows.filter(
      (row) => row.type === 'section' && sectionPath(row.title, row.identifier) === unit,
    );
    if (list !== undefined && rows !== undefined && rows.length > 0) {
      return { list, rows };
    }
  }
  return undefined;
}

function textsOf(
  fetched: readonly Fetched<EcfrParsed>[],
  unit: string,
): Result<ReadonlyMap<string, SectionText>, HabitatError> {
  const texts = new Map<string, SectionText>();
  for (const { item, parsed } of fetched) {
    if (item.unit !== unit || parsed.kind !== 'section') {
      continue;
    }
    const other = texts.get(item.cursor);
    const same =
      other === undefined ||
      (other.heading === parsed.heading &&
        other.paragraphs.join('\n') === parsed.paragraphs.join('\n'));
    if (!same) {
      return err({
        code: 'E_SOURCE_SHAPE',
        message: `${unit}: two fetches at cursor ${item.cursor} hold different text; drop one from the fetch log.`,
      });
    }
    texts.set(item.cursor, parsed);
  }
  return ok(texts);
}

function normalizeUnit(
  deps: EcfrAdapterDeps,
  unit: string,
  fetched: readonly Fetched<EcfrParsed>[],
): Result<NormalizedUnit, HabitatError> {
  const titles = fetched.flatMap(({ parsed }): TitlesList[] =>
    parsed.kind === 'titles' ? [parsed] : [],
  );
  const section = sectionRows(fetched, unit);
  const floor = section === undefined ? undefined : partFloor(section.list);
  if (titles.length === 0 || section === undefined || floor === undefined) {
    return err({
      code: 'E_ECFR_INCOMPLETE_CHAIN',
      message: `${unit}: titles.json or a versions list naming this section was not fetched; plan again.`,
    });
  }
  const part = normalizePart(section.list, titles);
  if (!part.ok) {
    return part;
  }
  const texts = textsOf(fetched, unit);
  if (!texts.ok) {
    return texts;
  }
  const versions = normalizeSection(section.rows, texts.value, floor);
  if (!versions.ok) {
    return versions;
  }
  const drafts: Draft[] = [
    ...part.value.entities.map((record) => ({ kind: 'entity' as const, record })),
    ...part.value.coverage.map((record) => ({ kind: 'coverage' as const, record })),
  ];
  const chunks: ChunkDraft[] = [];
  for (const { passage, chunks: pieces } of versions.value) {
    drafts.push({ kind: 'passage', record: passage });
    const id = deps.passageId(passage);
    pieces.forEach((piece, n) => {
      chunks.push({
        passage: id,
        n,
        heading: passage.heading,
        text: piece.text,
        tokens: piece.tokens,
      });
    });
  }
  return ok({ drafts, labels: [], chunks });
}

/**
 * The eCFR as a source adapter. Units are section citations (`12 CFR 1026.43`). Normalizing a
 * unit yields its part's entity and coverage drafts from every fetched `titles.json` that reports
 * no import in progress (`normalizePart`; the same for every section of the part, so they are
 * stored once), the section's passage drafts from `normalizeSection`, and one chunk draft per
 * derived chunk, numbered from 0 within each passage version and carrying the section's heading.
 * Normalizing fails with `E_ECFR_IMPORT_IN_PROGRESS` only when every fetched `titles.json` reports
 * an import; stopping a live run on a just-fetched importing copy is `refuseDuringImport`'s job.
 * Parse dispatches on the planned URL, checks that a response is for the part or section asked
 * for, and returns `E_BAD_INPUT` for a URL it does not plan. Every step is pure.
 */
export function createEcfrAdapter(deps: EcfrAdapterDeps): SourceAdapter<EcfrConfig, EcfrParsed> {
  return {
    id: 'ecfr',
    normalizerVersion: ECFR_NORMALIZER_VERSION,
    plan: planEcfr,
    parse: parseItem,
    normalize: (unit, fetched) => normalizeUnit(deps, unit, fetched),
  };
}
