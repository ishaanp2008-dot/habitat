import type { IsoDate } from '../../contracts/ids.ts';

/** One title as `titles.json` lists it. The dates are null only for a reserved title. */
export interface TitleInfo {
  readonly number: number;
  readonly name: string;
  readonly latestAmendedOn: IsoDate | null;
  readonly latestIssueDate: IsoDate | null;
  readonly upToDateAsOf: IsoDate | null;
  readonly reserved: boolean;
}

/** `titles.json`: every title, and whether the source is importing new data right now. */
export interface TitlesList {
  readonly kind: 'titles';
  /** `meta.date`, the day the list describes. */
  readonly date: IsoDate;
  readonly importInProgress: boolean;
  readonly titles: readonly TitleInfo[];
}

/**
 * One row of a part's versions list: one issue of one section or appendix at one amendment date.
 * `(identifier, amendmentDate)` is a key; the source can list one key more than once with
 * different issue dates (an editorial reissue).
 */
export interface VersionRow {
  /** The title number, `12`. */
  readonly title: number;
  /** The part number, `1026`. */
  readonly part: number;
  /** The section number, `1026.43`, or an appendix name. */
  readonly identifier: string;
  readonly name: string;
  readonly type: 'section' | 'appendix';
  /** The date from which this text is in force. The source's `date` always equals it. */
  readonly amendmentDate: IsoDate;
  /** The date the source published this text for `amendmentDate`. */
  readonly issueDate: IsoDate;
  readonly substantive: boolean;
  readonly removed: boolean;
  readonly subpart: string | null;
}

/** A part's versions list, rows in the order the source gave them. */
export interface VersionsList {
  readonly kind: 'versions';
  readonly title: number;
  readonly part: number;
  readonly latestAmendmentDate: IsoDate;
  readonly latestIssueDate: IsoDate;
  readonly rows: readonly VersionRow[];
}

/**
 * One section's text as fetched for one date, normalized: `heading` is the section's own `HEAD`
 * and `paragraphs` its block text in document order, each a canonical line (`canonicalLine`),
 * none empty, with the editorial `XREF` and `CITA` elements removed.
 */
export interface SectionText {
  readonly kind: 'section';
  /** The `N` attribute of the section element, `1026.43`. */
  readonly identifier: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
}

/** Anything the eCFR parser returns. */
export type EcfrParsed = TitlesList | VersionsList | SectionText;
