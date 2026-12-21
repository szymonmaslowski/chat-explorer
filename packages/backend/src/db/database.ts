import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { migrations } from './schema.js';

export class Database {
  private readonly connection: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(path: string) {
    this.connection = new DatabaseSync(path);
    this.connection.exec('PRAGMA journal_mode = WAL');
    this.connection.exec('PRAGMA foreign_keys = ON');
    this.connection.exec('PRAGMA busy_timeout = 5000');
    this.migrate();
  }

  all<Row>(sql: string, ...parameters: SQLInputValue[]): Row[] {
    return this.statement(sql).all(...parameters) as Row[];
  }

  get<Row>(sql: string, ...parameters: SQLInputValue[]): Row | undefined {
    return this.statement(sql).get(...parameters) as Row | undefined;
  }

  run(sql: string, ...parameters: SQLInputValue[]) {
    return this.statement(sql).run(...parameters);
  }

  // A transaction inside another one is a savepoint, so work that runs several steps, each with
  // its own transaction, can still be undone as one.
  transaction<Result>(work: () => Result): Result {
    const savepoint = this.depth === 0 ? null : `nested_${this.depth}`;
    this.connection.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.depth += 1;
    try {
      const result = work();
      this.connection.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      // A failed COMMIT may have ended the transaction already; the error that matters is the
      // first one.
      try {
        this.connection.exec(
          savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK',
        );
      } catch {}
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  close() {
    this.connection.close();
  }

  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.connection.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private migrate() {
    const { user_version: currentVersion } = this.get<{ user_version: number }>(
      'PRAGMA user_version',
    )!;
    migrations.slice(currentVersion).forEach((migration, index) => {
      this.transaction(() => {
        this.connection.exec(migration);
        this.connection.exec(`PRAGMA user_version = ${currentVersion + index + 1}`);
      });
    });
  }
}
