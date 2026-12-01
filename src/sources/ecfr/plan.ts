import type { HabitatError } from '../../contracts/errors.ts';
import type { IsoDate } from '../../contracts/ids.ts';
import type { Fetched, PlanItem } from '../../contracts/source.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { sectionCursor, sectionPath } from './keys.ts';
import { importInProgress } from './normalize-part.ts';
import type { EcfrParsed, TitlesList, VersionsList } from './types.ts';

/** The base of every eCFR request. No key is needed. */
export const ECFR_API = 'https://www.ecfr.gov/api/versioner/v1';

/** The URL of `titles.json`, the source's change detector and import flag. */
export const TITLES_URL = `${ECFR_API}/titles.json`;

/** One part of the eCFR to ingest, `{ title: 12, part: 1026 }`. */
export interface EcfrPart {
  readonly title: number;
  readonly part: number;
}

/** What an eCFR ingest covers. */
export interface EcfrConfig {
  readonly parts: readonly EcfrPart[];
}

/** The URL of a part's versions list. */
export function versionsUrl(title: number, part: number): string {
  return `${ECFR_API}/versions/title-${String(title)}.json?part=${String(part)}`;
}

/** The URL of one section's XML as in force on `date`. */
export function sectionUrl(title: number, part: number, identifier: string, date: IsoDate): string {
  return `${ECFR_API}/full/${date}/title-${String(title)}.xml?part=${String(part)}&section=${encodeURIComponent(identifier)}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The newest `titles.json` among those fetched: the greatest `meta.date`; among copies of that
 * date, one that reports no import in progress, so an import that ended within the day does not
 * hold back a copy that says so; then the greatest blob hash. The choice does not depend on fetch
 * order. Undefined when none was fetched.
 */
export function currentTitles(fetched: readonly Fetched<EcfrParsed>[]): TitlesList | undefined {
  let best: { list: TitlesList; blob: string } | undefined;
  for (const { parsed, blob } of fetched) {
    if (parsed.kind !== 'titles') {
      continue;
    }
    const order =
      best === undefined
        ? 1
        : compare(parsed.date, best.list.date) ||
          Number(best.list.importInProgress) - Number(parsed.importInProgress) ||
          compare(blob, best.blob);
    if (order > 0) {
      best = { list: parsed, blob };
    }
  }
  return best?.list;
}

/**
 * The applying versions list of a part among those fetched: the greatest
 * `(meta.latest_issue_date, meta.latest_amendment_date, blob hash)`, so the choice does not depend
 * on fetch order. Undefined when none was fetched.
 */
export function currentVersions(
  fetched: readonly Fetched<EcfrParsed>[],
  part: EcfrPart,
): VersionsList | undefined {
  let best: { list: VersionsList; blob: string } | undefined;
  for (const { parsed, blob } of fetched) {
    if (parsed.kind !== 'versions' || parsed.title !== part.title || parsed.part !== part.part) {
      continue;
    }
    const order =
      best === undefined
        ? 1
        : compare(parsed.latestIssueDate, best.list.latestIssueDate) ||
          compare(parsed.latestAmendmentDate, best.list.latestAmendmentDate) ||
          compare(blob, best.blob);
    if (order > 0) {
      best = { list: parsed, blob };
    }
  }
  return best?.list;
}

/**
 * `E_ECFR_IMPORT_IN_PROGRESS` while `titles` reports an import in progress, so nothing is
 * committed or snapshotted from a half-imported source; ok otherwise.
 */
export function refuseDuringImport(titles: TitlesList): Result<void, HabitatError> {
  return titles.importInProgress ? err(importInProgress()) : ok(undefined);
}

/**
 * The section fetches a versions list calls for: one per section amendment date that is not a
 * removal (its latest issued row is not `removed`), at the amendment date, with the cursor
 * `{amendment date}@{greatest issue date listed for it}`. So a date listed twice (a reissue) is
 * fetched once, at its latest issue; an issue date after the amendment date changes the cursor,
 * not the URL; and a date is fetched again only when a new issue date appears for it.
 * Appendices are skipped. Items follow the list's section order, then amendment date.
 */
export function sectionFetches(list: VersionsList): readonly PlanItem[] {
  const byKey = new Map<
    string,
    { identifier: string; date: IsoDate; issue: IsoDate; removed: boolean }
  >();
  for (const row of list.rows) {
    if (row.type !== 'section') {
      continue;
    }
    const key = `${row.identifier}\u0000${row.amendmentDate}`;
    const current = byKey.get(key);
    if (current === undefined || row.issueDate > current.issue) {
      byKey.set(key, {
        identifier: row.identifier,
        date: row.amendmentDate,
        issue: row.issueDate,
        removed: row.removed,
      });
    }
  }
  const sectionOrder = [...new Set(list.rows.map((row) => row.identifier))];
  return [...byKey.values()]
    .filter((key) => !key.removed)
    .sort(
      (a, b) =>
        sectionOrder.indexOf(a.identifier) - sectionOrder.indexOf(b.identifier) ||
        compare(a.date, b.date),
    )
    .map((key) => ({
      url: sectionUrl(list.title, list.part, key.identifier, key.date),
      cursor: sectionCursor(key.date, key.issue),
      unit: sectionPath(list.title, key.identifier),
    }));
}

/**
 * Every item an eCFR ingest of `config` wants, given what has been fetched: `titles.json` and
 * each part's versions list first, then the section fetches of each versions list fetched
 * (`sectionFetches`). While the newest `titles.json` (`currentTitles`) reports an import in
 * progress the plan is `titles.json` alone; an importing copy never outranks a settled copy of the
 * same date. Items are unique by `(url, cursor)` and in a fixed order.
 */
export function planEcfr(
  config: EcfrConfig,
  fetched: readonly Fetched<EcfrParsed>[],
): readonly PlanItem[] {
  const items: PlanItem[] = [{ url: TITLES_URL, cursor: '-', unit: null }];
  if (currentTitles(fetched)?.importInProgress === true) {
    return items;
  }
  const parts = config.parts.filter(
    (part, i) =>
      config.parts.findIndex((other) => other.title === part.title && other.part === part.part) ===
      i,
  );
  for (const part of parts) {
    items.push({ url: versionsUrl(part.title, part.part), cursor: '-', unit: null });
  }
  for (const part of parts) {
    const list = currentVersions(fetched, part);
    if (list !== undefined) {
      items.push(...sectionFetches(list));
    }
  }
  return items;
}
