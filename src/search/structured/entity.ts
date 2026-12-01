import type { EntityCandidate } from '../../contracts/errors.ts';
import { parseEntityKey, secEntityKey } from '../../contracts/ids.ts';
import type { StoredEntity } from '../../contracts/records.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { nameScore, nameWords, normalizeName } from './names.ts';

/**
 * The least name score, in millionths, that counts as a match (see `nameScore`). Since every word
 * asked must be in the name, this means the words asked are at least three sevenths of the name's
 * words: one word can name a name of at most two words ("Apple" for Apple Inc.), two words one of
 * at most four ("Tootsie Roll" for Tootsie Roll Industries), and one word of a longer name, such
 * as "Industries" or "Roll" for Tootsie Roll Industries, names nothing.
 */
export const MIN_NAME_SCORE = 600_000;

/**
 * How far, in millionths of a name score, a runner-up may trail the best match and still make the
 * name ambiguous. A name is resolved only when every other candidate trails it by more than this.
 */
export const NAME_MARGIN = 200_000;

/** Most near names an `outside_corpus` answer lists. */
export const MAX_NEAR_NAMES = 5;

/**
 * The outcome of resolving an entity name: one entity, several that match about equally well, or
 * none in the corpus, with up to five corpus entities that share a word with the name.
 */
export type EntityResolution =
  | { readonly status: 'found'; readonly entity: StoredEntity }
  | { readonly status: 'ambiguous'; readonly candidates: readonly EntityCandidate[] }
  | { readonly status: 'outside'; readonly nearNames: readonly EntityCandidate[] };

/**
 * `field` is a value given as an entity on its own; `exact` is a span inside free text, where only
 * an exact identifier, an upper-case ticker or a full name counts, so ordinary words never turn a
 * sentence into a fact query.
 */
export type EntityMode = 'field' | 'exact';

const candidate = (entity: StoredEntity): EntityCandidate => ({
  key: entity.key,
  name: entity.name,
});

function found(entity: StoredEntity | undefined): EntityResolution | undefined {
  return entity === undefined ? undefined : { status: 'found', entity };
}

function byIdentifier(reader: StoreReader, text: string): EntityResolution | undefined {
  const key = /^\d{1,10}$/.test(text) ? secEntityKey(text) : parseEntityKey(text);
  if (!key.ok) {
    return undefined;
  }
  return found(reader.entity(key.value)) ?? { status: 'outside', nearNames: [] };
}

function oneOf(entities: readonly StoredEntity[]): EntityResolution | undefined {
  const [first, ...rest] = entities;
  if (first === undefined) {
    return undefined;
  }
  return rest.length === 0
    ? { status: 'found', entity: first }
    : { status: 'ambiguous', candidates: entities.map(candidate) };
}

function namesOf(entity: StoredEntity): string[][] {
  return [entity.name, ...entity.formerNames].map(nameWords);
}

/**
 * Up to `MAX_NEAR_NAMES` entities, in key order, with a current or former name sharing a word with
 * `text` (compared as `nameWords`). They are offered as what the corpus holds, never as a match.
 */
export function nearNames(entities: readonly StoredEntity[], text: string): EntityCandidate[] {
  const wanted = new Set(nameWords(text));
  return entities
    .filter((entity) => namesOf(entity).some((name) => name.some((word) => wanted.has(word))))
    .slice(0, MAX_NEAR_NAMES)
    .map(candidate);
}

// The best score among the entity's names that contain every word asked; 0 when none does.
function scored(entity: StoredEntity, words: readonly string[]): number {
  if (words.length === 0) {
    return 0;
  }
  const containing = namesOf(entity).filter((name) => words.every((word) => name.includes(word)));
  const best = Math.max(0, ...containing.map((name) => nameScore(words, name)));
  return Math.round(best * 1_000_000);
}

/**
 * Resolves an entity as the facts and search inputs give it. Checked in order, and the first that
 * applies decides: an entity key (`sec:cik:0000320193`, `ecfr:12:1026`), a CIK of one to ten
 * digits, a ticker (any case in a field, upper case only in free text), then names. A name is
 * compared with each entity's current and former names, case, punctuation and corporate suffixes
 * ignored. In `exact` mode only a name equal to one of them matches. In `field` mode an entity is
 * a candidate only when one of its names contains every word asked, so a name never matches
 * through a word it merely shares with another company ("Apple Bank" never reads as Apple Inc.).
 * Each candidate scores the best `nameScore` of those names; the best is the answer when it scores
 * at least `MIN_NAME_SCORE` and every other candidate trails it by more than `NAME_MARGIN`.
 * Candidates within the margin make the name ambiguous, and all of them are returned in key
 * order: Habitat never picks one. With no match, the answer lists corpus entities that share a word with the name, which
 * says nothing about whether the entity exists outside the corpus.
 */
export function resolveEntity(
  reader: StoreReader,
  text: string,
  mode: EntityMode,
): EntityResolution {
  const trimmed = text.trim();
  const direct = byIdentifier(reader, trimmed);
  if (direct !== undefined) {
    return direct;
  }
  const entities = reader.entities();
  const ticker = mode === 'exact' ? trimmed : trimmed.toUpperCase();
  const byTicker = oneOf(entities.filter((entity) => entity.tickers.includes(ticker)));
  if (byTicker !== undefined) {
    return byTicker;
  }
  const words = nameWords(trimmed);
  if (mode === 'exact') {
    const name = normalizeName(trimmed);
    const exact = entities.filter(
      (entity) => name !== '' && namesOf(entity).some((n) => n.join(' ') === name),
    );
    return oneOf(exact) ?? { status: 'outside', nearNames: nearNames(entities, trimmed) };
  }
  const matches = entities
    .map((entity) => ({ entity, score: scored(entity, words) }))
    .filter((s) => s.score >= MIN_NAME_SCORE);
  const best = Math.max(...matches.map((s) => s.score));
  const close = matches.filter((s) => best - s.score <= NAME_MARGIN).map((s) => s.entity);
  return oneOf(close) ?? { status: 'outside', nearNames: nearNames(entities, trimmed) };
}
