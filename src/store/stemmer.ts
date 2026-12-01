import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { STOP_WORDS } from './stop-words.ts';

// Measured on the 6,807 distinct words of the saved eCFR samples: 425 have a stem that does not
// stem to itself, and each of those is recovered by one of these suffixes.
const querySuffixes = ['', 'e', 'es', 'ed', 'ing', 's', 'al', 'ion', 'er', 'y', 'ly'];

/**
 * FTS5's own tokenizer (`porter unicode61`, the one `schema.sql` declares for every full-text
 * table) run over arbitrary text in a private in-memory database, so query stems match indexed
 * stems exactly.
 */
export class Stemmer {
  readonly #db = new DatabaseSync(':memory:');
  readonly #clear: StatementSync;
  readonly #insert: StatementSync;
  readonly #read: StatementSync;
  #stopStems: ReadonlySet<string> | undefined;

  constructor() {
    this.#db.exec(
      "CREATE VIRTUAL TABLE probe USING fts5 (body, tokenize = 'porter unicode61');" +
        "CREATE VIRTUAL TABLE probe_terms USING fts5vocab (probe, 'instance');",
    );
    this.#clear = this.#db.prepare('DELETE FROM probe');
    this.#insert = this.#db.prepare('INSERT INTO probe (rowid, body) VALUES (1, ?)');
    this.#read = this.#db.prepare('SELECT term FROM probe_terms ORDER BY "offset"');
  }

  /** The stems of `text` in the order they occur, repeats included. */
  stems(text: string): string[] {
    this.#clear.run();
    this.#insert.run(text);
    const terms = this.#read.all().map((row) => String(row.term));
    this.#clear.run();
    return terms;
  }

  /**
   * A word FTS5 stems to exactly `stem`, for a query. Porter stemming is not idempotent (the stem
   * of "appraise" is `apprais`, whose own stem is `apprai`), and FTS5 stems query words too, so a
   * stem cannot always be queried as itself. Tries the stem, then the stem with a common suffix;
   * returns the stem unchanged when none of them stems back to it.
   */
  queryWord(stem: string): string {
    const word = querySuffixes
      .map((suffix) => stem + suffix)
      .find((candidate) => {
        const stems = this.stems(candidate);
        return stems.length === 1 && stems[0] === stem;
      });
    return word ?? stem;
  }

  /** The stems of `STOP_WORDS`. */
  stopStems(): ReadonlySet<string> {
    this.#stopStems ??= new Set(this.stems(STOP_WORDS.join(' ')));
    return this.#stopStems;
  }

  /** Closes the private database. */
  close(): void {
    this.#db.close();
  }
}
