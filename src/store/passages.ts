import type { InForceRange } from '../contracts/errors.ts';
import type { IsoDate } from '../contracts/ids.ts';
import type { StoredPassage } from '../contracts/records.ts';
import type { KnownDate, PassageRead } from '../contracts/store.ts';

/**
 * The versions of one citation that a knowledge bound sees, one per `validFrom`: among versions
 * with `knownFrom <= known`, the one with the greatest `(knownFrom, id)` for each `validFrom`.
 * Ordered by `validFrom`.
 */
export function keptVersions(
  versions: readonly StoredPassage[],
  known: KnownDate,
): StoredPassage[] {
  const best = new Map<IsoDate, StoredPassage>();
  for (const version of versions) {
    if (known !== 'latest' && version.knownFrom > known) {
      continue;
    }
    const held = best.get(version.validFrom);
    const later =
      held === undefined ||
      version.knownFrom > held.knownFrom ||
      (version.knownFrom === held.knownFrom && version.id > held.id);
    if (later) {
      best.set(version.validFrom, version);
    }
  }
  // The map holds one version per validFrom, so no two compare equal.
  return [...best.values()].sort((a, b) => (a.validFrom < b.validFrom ? -1 : 1));
}

/**
 * The ranges a citation is in force under a knowledge bound, from its kept versions: each
 * version that is not a tombstone runs from its `validFrom` to the next kept `validFrom`
 * (exclusive), or open while it is the last. Ranges that meet are merged, so the result is
 * ascending and no two ranges touch or overlap.
 */
export function inForceRanges(kept: readonly StoredPassage[]): InForceRange[] {
  const ranges: { from: IsoDate; to: IsoDate | null }[] = [];
  kept.forEach((version, index) => {
    if (version.removed) {
      return;
    }
    const to = kept[index + 1]?.validFrom ?? null;
    const last = ranges.at(-1);
    if (last?.to === version.validFrom) {
      last.to = to;
    } else {
      ranges.push({ from: version.validFrom, to });
    }
  });
  return ranges;
}

/**
 * The version of one citation in force on `validAt` as known at `known`: the kept version with
 * the greatest `validFrom <= validAt`. Its `validTo` is the next kept version's `validFrom`, or
 * null. A tombstone or no version means not in force, with every range the citation was.
 */
export function selectPassage(
  versions: readonly StoredPassage[],
  validAt: IsoDate,
  known: KnownDate,
): PassageRead {
  const kept = keptVersions(versions, known);
  let index = -1;
  kept.forEach((version, i) => {
    if (version.validFrom <= validAt) {
      index = i;
    }
  });
  const passage = kept[index];
  if (passage === undefined || passage.removed) {
    return { status: 'not_in_force', inForce: inForceRanges(kept) };
  }
  return { status: 'in_force', passage, validTo: kept[index + 1]?.validFrom ?? null };
}

const runs = /\d+|\D+/g;

function compareRuns(a: string, b: string): number {
  const aDigits = /^\d/.test(a);
  const bDigits = /^\d/.test(b);
  if (aDigits && bDigits) {
    const x = a.replace(/^0+(?=\d)/, '');
    const y = b.replace(/^0+(?=\d)/, '');
    return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders citations as a reader of the part would: runs of digits compare as numbers, so
 * `12 CFR 1026.5` comes before `12 CFR 1026.43`; other text compares by code unit. Citations that
 * compare equal this way fall back to plain string order, so the order is total.
 */
export function compareCitations(a: string, b: string): number {
  const x = a.match(runs) ?? [];
  const y = b.match(runs) ?? [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const order = compareRuns(x[i] ?? '', y[i] ?? '');
    if (order !== 0) {
      return order;
    }
  }
  return x.length - y.length || (a < b ? -1 : a > b ? 1 : 0);
}
