import type { PassageAnswer } from '../contracts/envelope.ts';
import type { HabitatError, NotFound } from '../contracts/errors.ts';
import type { IsoDate, RecordId } from '../contracts/ids.ts';
import type { StoredCoverage, StoredPassage } from '../contracts/records.ts';
import type { KnownDate, StoreReader } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import { parseCitation, type Citation } from '../search/structured/citation.ts';
import { nearNames } from '../search/structured/entity.ts';
import { notFound } from './not-found.ts';

/** What a passage request asks for: one citation, or one version by id. */
export type PassageTarget = { readonly citation: string } | { readonly id: RecordId };

/** The passage found, or the reason there is none. */
export type PassageOutcome =
  | { readonly kind: 'passage'; readonly passage: PassageAnswer }
  | { readonly kind: 'not_found'; readonly notFound: NotFound };

/** The eCFR page of a section as it stood on `date`. */
export function sectionUrl(citation: Citation, date: IsoDate): string {
  return `https://www.ecfr.gov/on/${date}/title-${String(citation.title)}/section-${citation.section}`;
}

/** The earlier of the knowledge date and the part's `up_to_date_as_of`; the latter under latest. */
export function currentAsOf(upToDate: IsoDate, known: KnownDate): IsoDate {
  return known !== 'latest' && known < upToDate ? known : upToDate;
}

function badCitation(text: string): HabitatError {
  return {
    code: 'E_BAD_CITATION',
    message: `E_BAD_CITATION: ${JSON.stringify(text)} is not a CFR section citation such as 12 CFR 1026.43.`,
  };
}

/** The current `ecfr_part` coverage of a citation's part; undefined when the part is not in the corpus. */
export function partCoverage(reader: StoreReader, citation: Citation): StoredCoverage | undefined {
  return reader.coverage(citation.entity).find((c) => c.kind === 'ecfr_part');
}

/**
 * `outside_corpus` for a section the snapshot does not hold. The near name is the citation's part
 * when the corpus holds that entity (the part is held, the section is not), and otherwise the
 * corpus entities sharing a word with the citation. Never a statement that the section does not
 * exist.
 */
export function sectionOutside(reader: StoreReader, citation: Citation, query: string): NotFound {
  const part = reader.entity(citation.entity);
  const nearNamesOf =
    part === undefined
      ? nearNames(reader.entities(), citation.path)
      : [{ key: part.key, name: part.name }];
  return notFound('outside_corpus', query, { nearNames: nearNamesOf });
}

/** A stored passage version as an answer, with its validity as read at `known`. */
export function passageAnswer(
  passage: StoredPassage,
  validTo: IsoDate | null,
  upToDate: IsoDate,
  validAt: IsoDate,
  known: KnownDate,
): PassageAnswer {
  const citation = parseCitation(passage.path);
  if (citation === undefined) {
    throw new Error(`stored passage path ${passage.path} is not a section citation`);
  }
  return {
    id: passage.id,
    entity: passage.entity,
    citation: passage.path,
    heading: passage.heading,
    text: passage.text,
    truncated: false,
    validity: {
      from: passage.validFrom,
      fromIsFloor: passage.validFromIsFloor,
      to: validTo,
      currentAsOf: validTo === null ? currentAsOf(upToDate, known) : null,
    },
    knownFrom: passage.knownFrom,
    url: sectionUrl(citation, validAt),
    match: null,
  };
}

/**
 * Reads one section as in force on `valid` and as known at `known`, testing in order: a citation
 * that does not parse (`E_BAD_CITATION`); a part outside the corpus (`outside_corpus`); a valid
 * date or knowledge date before the part's coverage floor (`before_coverage`), or a valid date
 * after its `up_to_date_as_of` (`after_coverage`); a section of which the snapshot holds no
 * version at all (`outside_corpus`, the part as its near name); then the version `passageAt`
 * selects, or `not_in_force` with every range the section was in force as known at `known`. `valid` defaults
 * to the part's `up_to_date_as_of`, or to the knowledge date when that is earlier. An id names one
 * version and reads its section at that version's `validFrom` unless `valid` is given; an id no
 * record has fails with `E_NO_SUCH_RECORD`.
 */
export function readPassage(
  reader: StoreReader,
  target: PassageTarget,
  valid: IsoDate | undefined,
  known: KnownDate,
): Result<PassageOutcome, HabitatError> {
  let text: string;
  let validAt = valid;
  if ('id' in target) {
    const version = reader.passage(target.id);
    if (version === undefined) {
      return err({
        code: 'E_NO_SUCH_RECORD',
        message: `E_NO_SUCH_RECORD: no passage has id ${target.id}.`,
      });
    }
    text = version.path;
    validAt ??= version.validFrom;
  } else {
    text = target.citation;
  }
  const citation = parseCitation(text);
  if (citation === undefined) {
    return err(badCitation(text));
  }
  const query = text.trim();
  const coverage = partCoverage(reader, citation);
  const floor = coverage?.from ?? null;
  const upToDate = coverage?.to ?? null;
  if (floor === null || upToDate === null) {
    const near = nearNames(reader.entities(), citation.path);
    return ok({
      kind: 'not_found',
      notFound: notFound('outside_corpus', query, { nearNames: near }),
    });
  }
  const at = validAt ?? currentAsOf(upToDate, known);
  if (at < floor || (known !== 'latest' && known < floor)) {
    return ok({ kind: 'not_found', notFound: notFound('before_coverage', query, { floor }) });
  }
  if (at > upToDate) {
    return ok({
      kind: 'not_found',
      notFound: notFound('after_coverage', query, { lastDate: upToDate }),
    });
  }
  // A part's coverage does not say every section was ingested: a path with no version at all is
  // outside what the snapshot holds, not a section that is not in force.
  if (reader.passageVersions(citation.entity, citation.path).length === 0) {
    return ok({ kind: 'not_found', notFound: sectionOutside(reader, citation, query) });
  }
  const read = reader.passageAt(citation.entity, citation.path, at, known);
  if (read.status === 'not_in_force') {
    const inForce = read.inForce;
    return ok({ kind: 'not_found', notFound: notFound('not_in_force', query, { inForce }) });
  }
  return ok({
    kind: 'passage',
    passage: passageAnswer(read.passage, read.validTo, upToDate, at, known),
  });
}
