import type { HabitatError } from '../../contracts/errors.ts';
import type { Fetched, NormalizedUnit, PlanItem, SourceAdapter } from '../../contracts/source.ts';
import { err, ok, type Result } from '../../core/result.ts';
import type { CompanyFiles } from './filings.ts';
import { normalizeCompany } from './normalize.ts';
import {
  parseCompanyFacts,
  parseSubmissions,
  parseSubmissionsPage,
  type CompanyFacts,
  type Submissions,
  type SubmissionsPage,
} from './parse.ts';

/** The companies to ingest, by CIK with or without leading zeros. Build one with `secConfig`. */
export interface SecConfig {
  readonly ciks: readonly string[];
}

/**
 * A config for the CIKs given, each padded to ten digits, duplicates removed, in the order given.
 * Fails with `E_BAD_INPUT` naming every entry that is not 1 to 10 digits, so a mistyped CIK in a
 * corpus file stops the run instead of silently dropping a company.
 */
export function secConfig(ciks: readonly string[]): Result<SecConfig, HabitatError> {
  const bad = ciks.filter((cik) => !/^\d{1,10}$/.test(cik));
  if (bad.length > 0) {
    const listed = bad.map((cik) => JSON.stringify(cik)).join(', ');
    return err({
      code: 'E_BAD_INPUT',
      message: `E_BAD_INPUT: not a CIK: ${listed}; a CIK is 1 to 10 digits, one per line.`,
    });
  }
  return ok({ ciks: [...new Set(ciks.map((cik) => cik.padStart(10, '0')))] });
}

/** One parsed SEC file. */
export type SecParsed =
  | { readonly kind: 'companyfacts'; readonly file: CompanyFacts }
  | { readonly kind: 'submissions'; readonly file: Submissions }
  | { readonly kind: 'submissions_page'; readonly name: string; readonly file: SubmissionsPage };

/** Bumped whenever the same SEC bytes would normalize to different records. */
export const SEC_NORMALIZER_VERSION = 1;

const host = 'https://data.sec.gov';

/** The companyfacts URL of a ten-digit CIK. */
export function companyFactsUrl(cik: string): string {
  return `${host}/api/xbrl/companyfacts/CIK${cik}.json`;
}

/** The submissions URL of a ten-digit CIK. */
export function submissionsUrl(cik: string): string {
  return `${host}/submissions/CIK${cik}.json`;
}

/** The URL of an older submissions page, given its file name. */
export function submissionsPageUrl(name: string): string {
  return `${host}/submissions/${name}`;
}

const urlPattern =
  /^https:\/\/data\.sec\.gov\/(?:api\/xbrl\/companyfacts\/CIK(\d{10})\.json|submissions\/CIK(\d{10})\.json|submissions\/(CIK(\d{10})-submissions-\d{3}\.json))$/;

function item(url: string, cik: string): PlanItem {
  return { url, cursor: '-', unit: cik };
}

function shapeError(message: string): HabitatError {
  return { code: 'E_SOURCE_SHAPE', message: `E_SOURCE_SHAPE: ${message}` };
}

/**
 * Plans every file of every company: its submissions file and companyfacts file first, then each
 * older submissions page a fetched submissions file names. Items are unique, ordered by company in
 * config order, each unit being the ten-digit CIK. A config built by `secConfig` holds only valid
 * CIKs; in any other config an entry that is not 1 to 10 digits names no URL.
 */
function planSec(config: SecConfig, fetched: readonly Fetched<SecParsed>[]): PlanItem[] {
  const items = new Map<string, PlanItem>();
  for (const raw of config.ciks) {
    if (!/^\d{1,10}$/.test(raw)) {
      continue;
    }
    const cik = raw.padStart(10, '0');
    for (const url of [submissionsUrl(cik), companyFactsUrl(cik)]) {
      items.set(url, item(url, cik));
    }
    const pages = fetched.flatMap((f) =>
      f.parsed.kind === 'submissions' && f.parsed.file.cik === cik ? f.parsed.file.olderPages : [],
    );
    for (const name of [...new Set(pages)].sort()) {
      const url = submissionsPageUrl(name);
      items.set(url, item(url, cik));
    }
  }
  return [...items.values()];
}

/**
 * Parses fetched bytes by the kind of file the URL names. Fails with `E_SOURCE_SHAPE` for a URL
 * that is not an SEC file Habitat plans, for bytes that are not UTF-8, and for any shape error,
 * whose message names the path.
 */
function parseSec(planItem: PlanItem, bytes: Uint8Array): Result<SecParsed, HabitatError> {
  const match = urlPattern.exec(planItem.url);
  if (match === null) {
    return err(shapeError(`not an SEC file URL: ${planItem.url}`));
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return err(shapeError(`${planItem.url}: not UTF-8`));
  }
  const [, factsCik, , pageName] = match;
  if (factsCik !== undefined) {
    const parsed = parseCompanyFacts(text);
    return parsed.ok ? ok({ kind: 'companyfacts', file: parsed.value }) : parsed;
  }
  if (pageName !== undefined) {
    const parsed = parseSubmissionsPage(text);
    return parsed.ok
      ? ok({ kind: 'submissions_page', name: pageName, file: parsed.value })
      : parsed;
  }
  const parsed = parseSubmissions(text);
  return parsed.ok ? ok({ kind: 'submissions', file: parsed.value }) : parsed;
}

/** Gathers the parsed files of one unit (a ten-digit CIK) for `normalizeCompany`. */
export function companyFilesOf(unit: string, fetched: readonly Fetched<SecParsed>[]): CompanyFiles {
  const companyFacts: CompanyFacts[] = [];
  const submissions: Submissions[] = [];
  const pages: { name: string; page: SubmissionsPage }[] = [];
  for (const f of fetched) {
    if (f.item.unit !== unit) {
      continue;
    }
    const parsed = f.parsed;
    switch (parsed.kind) {
      case 'companyfacts':
        companyFacts.push(parsed.file);
        break;
      case 'submissions':
        submissions.push(parsed.file);
        break;
      case 'submissions_page':
        pages.push({ name: parsed.name, page: parsed.file });
        break;
    }
  }
  return { companyFacts, submissions, pages };
}

/** The SEC company-facts source: plan, parse and normalize, all pure. */
export const secAdapter: SourceAdapter<SecConfig, SecParsed> = {
  id: 'sec',
  normalizerVersion: SEC_NORMALIZER_VERSION,
  plan: planSec,
  parse: parseSec,
  normalize(
    unit: string,
    fetched: readonly Fetched<SecParsed>[],
  ): Result<NormalizedUnit, HabitatError> {
    const normalized = normalizeCompany(companyFilesOf(unit, fetched));
    if (!normalized.ok) {
      return normalized;
    }
    if (normalized.value.entity !== `sec:cik:${unit}`) {
      return err({
        code: 'E_BAD_INPUT',
        message: `E_BAD_INPUT: files of ${normalized.value.entity} were fetched for unit ${unit}`,
      });
    }
    return ok(normalized.value.unit);
  },
};
