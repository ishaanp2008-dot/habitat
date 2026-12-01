import type { IsoDate } from '../../contracts/ids.ts';
import type { PassageDraft } from '../../contracts/records.ts';
import type { KnownDate } from '../../contracts/store.ts';

/**
 * The version of one section a read at `validAt` sees under the knowledge bound `known`, by the
 * passage read rule: among versions known by then, keep for each `validFrom` the one known
 * latest, then take the greatest `validFrom` on or before `validAt`. Returns undefined when no
 * version qualifies; a tombstone is returned as is, and means not in force. `versions` must hold
 * at most one draft per `(validFrom, knownFrom)`, as `normalizeSection` emits, so no id is needed
 * to break ties.
 */
export function passageInForce(
  versions: readonly PassageDraft[],
  validAt: IsoDate,
  known: KnownDate,
): PassageDraft | undefined {
  const kept = new Map<IsoDate, PassageDraft>();
  for (const version of versions) {
    if (known !== 'latest' && version.knownFrom > known) {
      continue;
    }
    const current = kept.get(version.validFrom);
    if (current === undefined || version.knownFrom > current.knownFrom) {
      kept.set(version.validFrom, version);
    }
  }
  let best: PassageDraft | undefined;
  for (const version of kept.values()) {
    if (
      version.validFrom <= validAt &&
      (best === undefined || version.validFrom > best.validFrom)
    ) {
      best = version;
    }
  }
  return best;
}

/**
 * The exclusive end of `version`'s validity under `known`: the smallest `validFrom` after its
 * own among the versions known by then, or null while it is the latest.
 */
export function validTo(
  versions: readonly PassageDraft[],
  version: PassageDraft,
  known: KnownDate,
): IsoDate | null {
  let next: IsoDate | null = null;
  for (const other of versions) {
    const isKnown = known === 'latest' || other.knownFrom <= known;
    if (
      isKnown &&
      other.validFrom > version.validFrom &&
      (next === null || other.validFrom < next)
    ) {
      next = other.validFrom;
    }
  }
  return next;
}
