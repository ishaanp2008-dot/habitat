import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import type { SnapshotInfo } from '../contracts/store.ts';
import type { Row } from './rows.ts';
import type { Stemmer } from './stemmer.ts';

/**
 * What every read needs: the database, the snapshot it reads (`seq` bounds every record row), and
 * the stemmer. `immutable` is true for an exported file, whose derived statistics can be cached.
 */
export interface ReadContext {
  readonly db: DatabaseSync;
  readonly seq: bigint;
  readonly info: SnapshotInfo;
  readonly immutable: boolean;
  readonly stemmer: Stemmer;
  readonly statements: StatementCache;
}

/** Prepared statements of one connection, kept by their SQL text. */
export class StatementCache {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** The prepared statement for `sql`, prepared once per connection. */
  get(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** Every row `sql` returns for `params`. */
  all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.get(sql).all(...params);
  }

  /** The first row `sql` returns for `params`, or undefined. */
  get1(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.get(sql).get(...params);
  }
}
