import type { IsoDate } from '../../contracts/ids.ts';
import { parseIsoDate } from '../../core/date.ts';

/** The citation of a section, `12 CFR 1026.43`: the passage path and the normalization unit. */
export function sectionPath(title: number, identifier: string): string {
  return `${String(title)} CFR ${identifier}`;
}

/**
 * The fetch-log cursor of one fetch of a section: `{amendment date}@{issue date}`, where the issue
 * date is the greatest one the versions list held for that amendment date when it was fetched.
 */
export function sectionCursor(amendmentDate: IsoDate, issueDate: IsoDate): string {
  return `${amendmentDate}@${issueDate}`;
}

/** The two dates of a section cursor, or undefined when `cursor` is not one. */
export function parseSectionCursor(
  cursor: string,
): { readonly amendmentDate: IsoDate; readonly issueDate: IsoDate } | undefined {
  const [amendment = '', issue = '', ...rest] = cursor.split('@');
  const amendmentDate = parseIsoDate(amendment);
  const issueDate = parseIsoDate(issue);
  if (rest.length > 0 || !amendmentDate.ok || !issueDate.ok) {
    return undefined;
  }
  return { amendmentDate: amendmentDate.value, issueDate: issueDate.value };
}
