import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';

function tables() {
  const database = new Database(':memory:');
  database.run('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
  database.run(
    'CREATE TABLE child (parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)',
  );
  const parents = () =>
    database.all<{ id: number }>('SELECT id FROM parent ORDER BY id').map((row) => row.id);
  return { database, parents };
}

describe('transactions', () => {
  it('undo only the inner work when an inner one fails and the outer one goes on', () => {
    const { database, parents } = tables();
    database.transaction(() => {
      database.run('INSERT INTO parent VALUES (1)');
      expect(() =>
        database.transaction(() => {
          database.run('INSERT INTO parent VALUES (2)');
          throw new Error('inner');
        }),
      ).toThrow('inner');
      database.run('INSERT INTO parent VALUES (3)');
    });
    expect(parents()).toEqual([1, 3]);
  });

  it('undo everything when the outer one fails', () => {
    const { database, parents } = tables();
    expect(() =>
      database.transaction(() => {
        database.transaction(() => database.run('INSERT INTO parent VALUES (1)'));
        throw new Error('outer');
      }),
    ).toThrow('outer');
    expect(parents()).toEqual([]);
  });

  it('work again after a COMMIT that failed', () => {
    const { database, parents } = tables();
    // The foreign key is checked at COMMIT, which fails.
    expect(() => database.transaction(() => database.run('INSERT INTO child VALUES (7)'))).toThrow(
      /FOREIGN KEY/,
    );
    database.transaction(() => {
      database.transaction(() => database.run('INSERT INTO parent VALUES (1)'));
    });
    expect(parents()).toEqual([1]);
  });
});
