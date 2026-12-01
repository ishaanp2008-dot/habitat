import type { HabitatError } from '../../contracts/errors.ts';
import { ecfrEntityKey, type EntityKey, type IsoDate } from '../../contracts/ids.ts';
import type { PassageDraft } from '../../contracts/records.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { chunkParagraphs, type TextChunk } from '../../text/chunk.ts';
import { parseSectionCursor, sectionCursor, sectionPath } from './keys.ts';
import { passageInForce } from './passage-at.ts';
import type { SectionText, VersionRow } from './types.ts';

/** One emitted version of a section and the chunks derived from it (none for a tombstone). */
export interface SectionVersion {
  readonly passage: PassageDraft;
  readonly chunks: readonly TextChunk[];
}

// One fetched text of one amendment date, or the removal row of one (text null).
interface Observation {
  readonly amendmentDate: IsoDate;
  readonly issueDate: IsoDate;
  readonly text: SectionText | null;
  readonly known: IsoDate;
}

interface Content {
  readonly heading: string;
  readonly text: string;
  readonly paragraphs: readonly string[];
}

function content(text: SectionText | null): Content | null {
  return text === null
    ? null
    : { heading: text.heading, text: text.paragraphs.join('\n'), paragraphs: text.paragraphs };
}

function sameContent(have: PassageDraft | undefined, want: Content | null): boolean {
  if (have === undefined || have.removed) {
    return want === null;
  }
  return want !== null && have.heading === want.heading && have.text === want.text;
}

function chainError(
  code: 'E_ECFR_INCOMPLETE_CHAIN' | 'E_SOURCE_SHAPE',
  message: string,
): HabitatError {
  return { code, message };
}

/**
 * Turns one section's complete version list and the texts fetched for it into passage drafts.
 *
 * `versions` holds every row the part's versions list gives for the section, in any order.
 * `textsByCursor` holds the parsed texts fetched for it, keyed by their `sectionCursor`. Each
 * amendment date is an observation per fetched cursor; a removal (an amendment date whose latest
 * issued row is `removed`) is an observation with no text. An observation is known from the
 * earliest issue date listed for its amendment date that is after the previous fetch's cursor (if
 * any), not after its own cursor, and has a row whose `removed` flag matches the observation: a
 * removed row for a removal, a row that is not removed for a text. So a removal is never dated
 * from an issue that still published the text, nor a text from an issue that listed a removal.
 *
 * Guarantees: a draft exists only where the section's heading or text changes, valid from the
 * amendment date and known from the earliest date that text was seen, so an unchanged reissue or
 * an amendment that leaves the text as it was adds nothing; a removal is a tombstone with empty
 * heading and text; `validFromIsFloor` is set exactly when `validFrom` is `floor`, the part's
 * coverage floor. For every observation, `passageInForce` over the result at its amendment date
 * and known date gives that observation's text. Drafts are ordered by `(knownFrom, validFrom)`.
 * The output does not depend on the order of `versions`.
 *
 * Fails with `E_ECFR_INCOMPLETE_CHAIN`, emitting nothing, when an amendment date that is not a
 * removal has no fetched text; with `E_SOURCE_SHAPE` when a text names another section or a
 * cursor the list does not hold. Throws if `versions` is empty or mixes sections, which callers
 * rule out by grouping one parsed list.
 */
export function normalizeSection(
  versions: readonly VersionRow[],
  textsByCursor: ReadonlyMap<string, SectionText>,
  floor: IsoDate,
): Result<readonly SectionVersion[], HabitatError> {
  const first = versions[0];
  if (first === undefined) {
    throw new RangeError('normalizeSection needs at least one version row');
  }
  const { title, part, identifier } = first;
  if (
    versions.some(
      (row) =>
        row.title !== title ||
        row.part !== part ||
        row.identifier !== identifier ||
        row.type !== 'section',
    )
  ) {
    throw new RangeError('normalizeSection takes the section rows of one section only');
  }
  const path = sectionPath(title, identifier);
  const entity = ecfrEntityKey(title, part);
  if (!entity.ok) {
    return err(chainError('E_SOURCE_SHAPE', `${path}: title or part out of range.`));
  }
  const observations = observe(versions, textsByCursor, path);
  if (!observations.ok) {
    return observations;
  }
  return ok(emit(observations.value, entity.value, path, floor));
}

function observe(
  versions: readonly VersionRow[],
  textsByCursor: ReadonlyMap<string, SectionText>,
  path: string,
): Result<readonly Observation[], HabitatError> {
  const issuesByDate = new Map<IsoDate, VersionRow[]>();
  for (const row of versions) {
    issuesByDate.set(row.amendmentDate, [...(issuesByDate.get(row.amendmentDate) ?? []), row]);
  }
  const fetched = new Map<IsoDate, { issueDate: IsoDate; text: SectionText | null }[]>();
  // Sorted, so the first problem reported does not depend on the order the inputs arrived in.
  for (const [cursor, text] of [...textsByCursor].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const parsed = parseSectionCursor(cursor);
    const rows = parsed === undefined ? undefined : issuesByDate.get(parsed.amendmentDate);
    if (parsed === undefined || !rows?.some((row) => row.issueDate === parsed.issueDate)) {
      return err(
        chainError(
          'E_SOURCE_SHAPE',
          `${path}: fetched cursor ${cursor} names no row of the versions list.`,
        ),
      );
    }
    if (text.identifier !== versions[0]?.identifier) {
      return err(
        chainError(
          'E_SOURCE_SHAPE',
          `${path}: the text fetched at ${cursor} is section ${text.identifier}.`,
        ),
      );
    }
    fetched.set(parsed.amendmentDate, [
      ...(fetched.get(parsed.amendmentDate) ?? []),
      { issueDate: parsed.issueDate, text },
    ]);
  }
  const observations: Observation[] = [];
  for (const [amendmentDate, rows] of [...issuesByDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const issues = [...new Set(rows.map((row) => row.issueDate))].sort();
    const latest = rows.filter((row) => row.issueDate === issues[issues.length - 1]);
    const texts = fetched.get(amendmentDate) ?? [];
    if (latest.some((row) => row.removed)) {
      const issueDate = issues[issues.length - 1] ?? amendmentDate;
      if (texts.some((entry) => entry.issueDate === issueDate)) {
        return err(
          chainError(
            'E_SOURCE_SHAPE',
            `${path}: text was fetched for the removal at ${sectionCursor(amendmentDate, issueDate)}.`,
          ),
        );
      }
      texts.push({ issueDate, text: null });
    } else if (texts.length === 0) {
      return err(
        chainError(
          'E_ECFR_INCOMPLETE_CHAIN',
          `${path}: no text was fetched for amendment date ${amendmentDate}; fetch it before normalizing this section.`,
        ),
      );
    }
    texts.sort((a, b) => (a.issueDate < b.issueDate ? -1 : a.issueDate > b.issueDate ? 1 : 0));
    let previous: IsoDate | undefined;
    for (const entry of texts) {
      const removal = entry.text === null;
      const known = issues.find(
        (issue) =>
          (previous === undefined || issue > previous) &&
          issue <= entry.issueDate &&
          rows.some((row) => row.issueDate === issue && row.removed === removal),
      );
      // The cursor's own issue is listed and normally has a matching row; it bounds the search.
      observations.push({ amendmentDate, ...entry, known: known ?? entry.issueDate });
      previous = entry.issueDate;
    }
  }
  return ok(observations);
}

function emit(
  observations: readonly Observation[],
  entity: EntityKey,
  path: string,
  floor: IsoDate,
): readonly SectionVersion[] {
  const knownDates = [...new Set(observations.map((o) => o.known))].sort();
  const amendmentDates = [...new Set(observations.map((o) => o.amendmentDate))].sort();
  const emitted: SectionVersion[] = [];
  const drafts: PassageDraft[] = [];
  for (const known of knownDates) {
    for (const amendmentDate of amendmentDates) {
      const seen = observations.filter(
        (o) => o.amendmentDate === amendmentDate && o.known <= known,
      );
      const latest = seen.reduce<Observation | undefined>(
        (best, o) => (best === undefined || o.known > best.known ? o : best),
        undefined,
      );
      if (latest === undefined) {
        continue;
      }
      const want = content(latest.text);
      if (sameContent(passageInForce(drafts, amendmentDate, known), want)) {
        continue;
      }
      const passage: PassageDraft = {
        entity,
        path,
        heading: want?.heading ?? '',
        text: want?.text ?? '',
        removed: want === null,
        validFrom: amendmentDate,
        validFromIsFloor: amendmentDate === floor,
        knownFrom: known,
      };
      drafts.push(passage);
      emitted.push({ passage, chunks: want === null ? [] : chunkParagraphs(want.paragraphs) });
    }
  }
  return emitted;
}
