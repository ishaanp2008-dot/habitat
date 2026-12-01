import type { HabitatError } from '../../contracts/errors.ts';
import { ecfrEntityKey, type IsoDate, type IsoTimestamp } from '../../contracts/ids.ts';
import type { CoverageDraft, EntityDraft } from '../../contracts/records.ts';
import { parseIsoTimestamp } from '../../core/date.ts';
import { err, ok, type Result } from '../../core/result.ts';
import type { TitlesList, VersionsList } from './types.ts';

/** The drafts that describe one part as a whole. */
export interface PartDrafts {
  /** One entity version per distinct `up_to_date_as_of`, oldest first. */
  readonly entities: readonly EntityDraft[];
  /**
   * Per distinct `up_to_date_as_of`, oldest first: `member`, then `ecfr_part` from the coverage
   * floor to that date.
   */
  readonly coverage: readonly CoverageDraft[];
}

/**
 * The coverage floor of a part: the earliest amendment date anywhere in its versions list,
 * sections and appendices alike. Text in force on that date is known to be in force then, not
 * since when. Undefined for an empty list.
 */
export function partFloor(list: VersionsList): IsoDate | undefined {
  let floor: IsoDate | undefined;
  for (const row of list.rows) {
    if (floor === undefined || row.amendmentDate < floor) {
      floor = row.amendmentDate;
    }
  }
  return floor;
}

/**
 * The entity and coverage drafts of one part, from its applying versions list and every logged
 * `titles.json`. Copies that report an import in progress are ignored. Each remaining copy gives
 * one entity version and one `member` and one `ecfr_part` coverage version, all with `asOf` the
 * title's `up_to_date_as_of` in that copy at midnight UTC; copies that agree on that date give the
 * same drafts once. So the output is a function of the set of copies, and the drafts of a subset
 * of copies are a subset of the drafts of the whole set, which keeps split runs and one run over
 * the same blobs equal. `member` is emitted here because the source contract has no corpus unit.
 *
 * Fails with `E_ECFR_INCOMPLETE_CHAIN` when no copy is given, with `E_ECFR_IMPORT_IN_PROGRESS`
 * when every copy reports an import, and with `E_SOURCE_SHAPE` when the list is empty or a copy
 * that is not importing gives no `up_to_date_as_of` for the title.
 */
export function normalizePart(
  list: VersionsList,
  titles: readonly TitlesList[],
): Result<PartDrafts, HabitatError> {
  const name = `${String(list.title)} CFR Part ${String(list.part)}`;
  if (titles.length === 0) {
    return err({
      code: 'E_ECFR_INCOMPLETE_CHAIN',
      message: `${name}: titles.json was not fetched; plan again.`,
    });
  }
  const settled = titles.filter((copy) => !copy.importInProgress);
  if (settled.length === 0) {
    return err(importInProgress());
  }
  const floor = partFloor(list);
  const key = ecfrEntityKey(list.title, list.part);
  const dates = new Map<IsoDate, IsoTimestamp>();
  for (const copy of settled) {
    const upToDate = copy.titles.find((entry) => entry.number === list.title)?.upToDateAsOf;
    const asOf = parseIsoTimestamp(`${upToDate ?? ''}T00:00:00.000Z`);
    if (upToDate === undefined || upToDate === null || !asOf.ok) {
      return err({
        code: 'E_SOURCE_SHAPE',
        message: `${name}: a titles.json of ${copy.date} gives no up_to_date_as_of for the title; refetch it.`,
      });
    }
    dates.set(upToDate, asOf.value);
  }
  if (floor === undefined || !key.ok) {
    return err({
      code: 'E_SOURCE_SHAPE',
      message: `${name}: the versions list is empty or names a part out of range; refetch it.`,
    });
  }
  const entities: EntityDraft[] = [];
  const coverage: CoverageDraft[] = [];
  for (const [upToDate, asOf] of [...dates].sort(([a], [b]) => (a < b ? -1 : 1))) {
    entities.push({
      key: key.value,
      kind: 'regulation',
      name,
      tickers: [],
      formerNames: [],
      attrs: [],
      asOf,
    });
    coverage.push(
      { scope: key.value, kind: 'member', from: null, to: null, detail: [], asOf },
      { scope: key.value, kind: 'ecfr_part', from: floor, to: upToDate, detail: [], asOf },
    );
  }
  return ok({ entities, coverage });
}

/** The error every eCFR step returns while `titles.json` reports an import in progress. */
export function importInProgress(): HabitatError {
  return {
    code: 'E_ECFR_IMPORT_IN_PROGRESS',
    message: 'The eCFR reports an import in progress; run the ingest again after it ends.',
  };
}
