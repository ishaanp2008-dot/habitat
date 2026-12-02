import type { IsoDate } from '../../contracts/ids.ts';
import type { StoredPassage } from '../../contracts/records.ts';
import type { AnswerService } from '../../contracts/service.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { factsInput } from '../../contracts/tools.ts';
import { addDays, compareIsoDates, daysBetween, parseIsoDate } from '../../core/date.ts';
import type { Rng } from '../../core/rng.ts';
import { nameWords } from '../../search/structured/names.ts';
import { cikOf } from './fact-reads.ts';
import type { TaskDraft } from './fact-families.ts';
import { companyPhrase, unitPhrase, vintagePhrase } from './phrasing.ts';

/**
 * Days after a version takes effect within which regulation questions pick their dates. A
 * snapshot may not hold every amendment of a section (a fixture cut keeps only some), so a date
 * long after a version's start could name text that was in fact replaced; staying close to the
 * start keeps questions to dates the held versions cover.
 */
export const REGULATION_WINDOW_DAYS = 180;

/** One held version of a section and the first and last day a question may name for it. */
export interface RegulationWindow {
  readonly version: StoredPassage;
  readonly from: IsoDate;
  readonly to: IsoDate;
}

/** A section of a regulation part, the part's `up_to_date_as_of` date and the section's windows. */
export interface RegulationSection {
  readonly entity: string;
  readonly citation: string;
  readonly known: IsoDate;
  readonly windows: readonly RegulationWindow[];
}

function minDate(a: IsoDate, b: IsoDate): IsoDate {
  return compareIsoDates(a, b) <= 0 ? a : b;
}

/**
 * Each held version of each section that a later held version (or a removal) replaced, with the
 * dates questions may name for it: from its start to the day before the next version, at most
 * `REGULATION_WINDOW_DAYS` days, never past the part's `up_to_date_as_of`. The last version of a
 * section gets no window, since the snapshot cannot show when it stopped being in force; nor does
 * a removed version (a tombstone).
 */
export function regulationWindows(reader: StoreReader): RegulationSection[] {
  const out: RegulationSection[] = [];
  for (const entity of reader.entities()) {
    const part = reader.coverage(entity.key).find((entry) => entry.kind === 'ecfr_part');
    if (part?.to === null || part?.to === undefined) {
      continue;
    }
    const known = part.to;
    for (const citation of reader.passagePaths(entity.key)) {
      const versions = reader.passageVersions(entity.key, citation);
      const windows: RegulationWindow[] = [];
      versions.forEach((version, i) => {
        const next = versions[i + 1];
        if (
          next === undefined ||
          version.removed ||
          compareIsoDates(version.validFrom, known) > 0
        ) {
          return;
        }
        const capped = minDate(addDays(version.validFrom, REGULATION_WINDOW_DAYS - 1), known);
        const to = minDate(capped, addDays(next.validFrom, -1));
        if (compareIsoDates(to, version.validFrom) >= 0) {
          windows.push({ version, from: version.validFrom, to });
        }
      });
      out.push({ entity: entity.key, citation, known, windows });
    }
  }
  return out;
}

function dayIn(window: RegulationWindow, rng: Rng): IsoDate {
  return addDays(window.from, rng.int(0, daysBetween(window.from, window.to)));
}

function inForce(
  reader: StoreReader,
  section: RegulationSection,
  day: IsoDate,
): StoredPassage | undefined {
  const read = reader.passageAt(
    section.entity as StoredPassage['entity'],
    section.citation,
    day,
    section.known,
  );
  return read.status === 'in_force' ? read.passage : undefined;
}

function eCfrVintage(known: IsoDate): string {
  return `according to the eCFR's point-in-time versions published on or before ${known}`;
}

// Keeps the first draft of each question text.
function distinct(): { readonly add: (drafts: TaskDraft[], draft: TaskDraft) => void } {
  const asked = new Set<string>();
  return {
    add: (drafts, draft) => {
      if (!asked.has(draft.question)) {
        asked.add(draft.question);
        drafts.push(draft);
      }
    },
  };
}

/**
 * Regulation questions with mechanical answers, alternating between two kinds: the date the text
 * in force on a given day took effect (only for versions whose start is a real amendment date, not
 * the coverage floor), and whether a section's text differed between two days (yes when the two
 * days fall in versions with different text). Days are drawn only from `regulationWindows`, and
 * each is checked to select the expected version through the snapshot's in-force read. A question
 * drawn twice is asked once.
 */
export function regulationTasks(reader: StoreReader, rng: Rng, count: number): TaskDraft[] {
  const all = regulationWindows(reader);
  const dated = rng
    .fork('dated')
    .shuffle(
      all.flatMap((section) =>
        section.windows
          .filter((w) => !w.version.validFromIsFloor)
          .map((window) => ({ section, window })),
      ),
    );
  const pairs = rng
    .fork('pairs')
    .shuffle(
      all.flatMap((section) =>
        section.windows.flatMap((first, i) =>
          section.windows.slice(i).map((second) => ({ section, first, second })),
        ),
      ),
    );
  const days = rng.fork('days');
  const drafts: TaskDraft[] = [];
  const once = distinct();
  for (let i = 0; drafts.length < count && (i < dated.length || i < pairs.length); i++) {
    const date = dated[i];
    if (date !== undefined && drafts.length < count) {
      const day = dayIn(date.window, days);
      if (inForce(reader, date.section, day)?.id === date.window.version.id) {
        once.add(drafts, {
          idPrefix: 'regulation',
          family: 'lookup',
          question:
            `${capitalized(eCfrVintage(date.section.known))}, on what date did the text of ` +
            `${date.section.citation} that was in force on ${day} take effect? Answer as YYYY-MM-DD.`,
          answerKind: 'date',
          tolerance: null,
          gold: {
            kind: 'date',
            value: date.window.version.validFrom,
            evidence: [date.section.citation, date.window.version.id],
          },
        });
      }
    }
    const pair = pairs[i];
    if (pair !== undefined && drafts.length < count) {
      const early = dayIn(pair.first, days);
      const late = dayIn(pair.second, days);
      const [d1, d2] = compareIsoDates(early, late) <= 0 ? [early, late] : [late, early];
      const v1 = inForce(reader, pair.section, d1);
      const v2 = inForce(reader, pair.section, d2);
      if (d1 !== d2 && v1 !== undefined && v2 !== undefined) {
        once.add(drafts, {
          idPrefix: 'regulation',
          family: 'lookup',
          question:
            `${capitalized(eCfrVintage(pair.section.known))}, was the text of ${pair.section.citation} ` +
            `in force on ${d2} different from its text in force on ${d1}? Answer yes or no.`,
          answerKind: 'text',
          tolerance: null,
          gold: {
            kind: 'text',
            value: v1.text === v2.text && v1.heading === v2.heading ? 'no' : 'yes',
            evidence: [pair.section.citation, ...new Set([v1.id, v2.id])],
          },
        });
      }
    }
  }
  return drafts;
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function shiftYears(date: IsoDate, years: number): IsoDate {
  const shifted = `${String(Number(date.slice(0, 4)) + years).padStart(4, '0')}${date.slice(4)}`;
  const parsed = parseIsoDate(shifted);
  // 29 February shifted to a year that has none becomes 28 February.
  return parsed.ok ? parsed.value : parseOrThrow(`${shifted.slice(0, 8)}28`);
}

function parseOrThrow(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(`not a date: ${text}`);
  }
  return parsed.value;
}

/** Words constructed company names are drawn from. */
export const CONSTRUCTED_NAME_WORDS = {
  first: [
    'Velmora',
    'Quistrel',
    'Harrowmere',
    'Tolvane',
    'Brisken',
    'Caldrith',
    'Ostervane',
    'Pellicor',
  ],
  second: [
    'Ceramics',
    'Logistics',
    'Biosystems',
    'Textiles',
    'Instruments',
    'Polymers',
    'Foods',
    'Freight',
  ],
  suffix: ['Holdings Inc.', 'Corp.', 'Group Inc.', 'Industries Inc.'],
} as const;

/**
 * Unanswerable questions, alternating between two kinds. A future fiscal year: a company's latest
 * fiscal year in the snapshot plus five to eight years, with its dates projected by whole years,
 * kept only when the projected year ends after `published`, so no filing on or before that date can
 * report it. A constructed company: a name drawn from `CONSTRUCTED_NAME_WORDS`, kept only when it
 * shares no word with any entity name in the snapshot and the index resolves it to nothing. A
 * question drawn twice is asked once, so a small snapshot can yield fewer than `count`, and a kind
 * that runs out of new questions leaves the rest to the other.
 */
export function unanswerableTasks(
  reader: StoreReader,
  service: AnswerService,
  published: IsoDate,
  rng: Rng,
  count: number,
): TaskDraft[] {
  const companies = reader.entities().flatMap((entity) => {
    const cik = cikOf(entity);
    const fiscalYears = reader
      .fiscalPeriods(entity.key)
      .filter((p) => p.label.periodClass === 'FY');
    const latest = fiscalYears.at(-1);
    return cik === undefined || latest === undefined ? [] : [{ entity, cik, latest }];
  });
  const taken = new Set(reader.entities().flatMap((entity) => nameWords(entity.name)));
  const drafts: TaskDraft[] = [];
  const once = distinct();
  const pick = rng.fork('company');
  const names = rng.fork('names');
  const vintage = vintagePhrase('latest', published);
  for (let i = 0; drafts.length < count && i < 4 * count + 8; i++) {
    const company =
      companies.length === 0 ? undefined : companies[pick.int(0, companies.length - 1)];
    if (i % 2 === 0 && company !== undefined) {
      const years = 5 + pick.int(0, 3);
      const year = company.latest.label.fiscalYear + years;
      const start = shiftYears(company.latest.dates.start ?? company.latest.dates.end, years);
      const end = shiftYears(company.latest.dates.end, years);
      if (compareIsoDates(end, published) <= 0) {
        continue;
      }
      const who = companyPhrase(
        company.entity.name,
        company.cik,
        company.entity.tickers[0] ?? null,
      );
      once.add(drafts, {
        idPrefix: 'unanswerable-future',
        family: 'unanswerable',
        question:
          `What was the revenue of ${who} for fiscal year ${String(year)} (expected to run from ` +
          `${start} to ${end}), ${vintage}? Answer in ${unitPhrase('USD')}.`,
        answerKind: 'not_found',
        tolerance: null,
        gold: {
          kind: 'not_found',
          reason: `fiscal year ${String(year)} ends on ${end}, after ${published}, so no filing the question allows reports it`,
        },
      });
      continue;
    }
    const words = CONSTRUCTED_NAME_WORDS;
    const name = [
      words.first[names.int(0, words.first.length - 1)],
      words.second[names.int(0, words.second.length - 1)],
      words.suffix[names.int(0, words.suffix.length - 1)],
    ].join(' ');
    if (nameWords(name).some((word) => taken.has(word)) || resolves(service, name)) {
      continue;
    }
    const year = Number(published.slice(0, 4)) - 1;
    once.add(drafts, {
      idPrefix: 'unanswerable-constructed',
      family: 'unanswerable',
      question:
        `What was the revenue of ${name} for fiscal year ${String(year)} (${String(year)}-01-01 to ` +
        `${String(year)}-12-31), ${vintage}? Answer in ${unitPhrase('USD')}.`,
      answerKind: 'not_found',
      tolerance: null,
      gold: {
        kind: 'not_found',
        reason: `constructed company name: it shares no word with any entity in snapshot ${reader.snapshot().id.slice(0, 12)}`,
      },
    });
  }
  return drafts;
}

// Whether the index resolves `name` to an entity: anything but an outside_corpus answer with no
// near names counts as resolving.
function resolves(service: AnswerService, name: string): boolean {
  const answer = service.facts(
    factsInput.parse({ entities: [name], metrics: ['revenue'], periods: ['latest'] }),
  );
  if (!answer.ok) {
    return true;
  }
  const [missing] = answer.value.notFound;
  return !(
    answer.value.facts.length === 0 &&
    missing?.code === 'outside_corpus' &&
    missing.detail.nearNames.length === 0
  );
}
