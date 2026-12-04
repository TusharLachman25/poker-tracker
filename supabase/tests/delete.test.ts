import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GROUP, SECRET, Table, call, freshDb, queueDeal, rigDeck } from './harness';

/**
 * Deleting a finished game from the server: the table and everything at it.
 * (Taking it out of Sessions and the leaderboard is the app's half, in the
 * ledger; see the store's tests.)
 */

let db: PGlite;
beforeAll(async () => {
  db = await freshDb();
  await rigDeck(db);
});
beforeEach(async () => {
  await db.exec(`
    delete from test_cards;
    update poker_tables set closed_at = now(), phase = 'closed' where closed_at is null;
  `);
});

const remove = (id: string, group = GROUP, secret = SECRET) =>
  call(db, 'poker_delete', { p_group: group, p_secret: secret, p_table: id });

const count = async (table: string, id: string) =>
  (await db.query<{ n: number }>(`select count(*)::int as n from ${table} where ${table === 'poker_tables' ? 'id' : 'table_id'} = $1`, [id]))
    .rows[0].n;

/** Two players, a hand, and the host ends it: a finished game with results and a history. */
async function finishedGame() {
  const table = await Table.open(db);
  await queueDeal(db, {}, '');
  for (const s of [0, 1]) await table.sit(s);
  await table.dealNow();
  await table.actNext('fold');
  const v = await table.end(true);
  expect(v.closedAt).not.toBeNull();
  return table;
}

const listed = async (id: string) =>
  (await call<{ tables: { id: string }[] }>(db, 'poker_list', { p_group: GROUP, p_secret: SECRET })).tables.some((t) => t.id === id);

describe('deleting a finished game', () => {
  it('takes away the table, its results and its hand history', async () => {
    const table = await finishedGame();
    expect(await count('poker_entries', table.id)).toBe(2);
    expect(await count('poker_events', table.id)).toBeGreaterThan(0);
    expect(await listed(table.id)).toBe(true);

    await remove(table.id);
    for (const t of ['poker_tables', 'poker_seats', 'poker_entries', 'poker_events']) {
      expect(await count(t, table.id), t).toBe(0);
    }
    expect(await listed(table.id)).toBe(false);
  });

  it('leaves a game still being played alone', async () => {
    const table = await Table.open(db);
    await queueDeal(db, {}, '');
    for (const s of [0, 1]) await table.sit(s);
    await table.dealNow();
    await expect(remove(table.id)).rejects.toThrow(/End the game before deleting it/);
    expect(await count('poker_tables', table.id)).toBe(1);
    expect((await table.view()).phase).toBe('preflop');
  });

  it('is no error twice over: two phones can delete it at once', async () => {
    const table = await finishedGame();
    await remove(table.id);
    await expect(remove(table.id)).resolves.not.toThrow();
  });

  it('needs the group password, and only reaches the group’s own games', async () => {
    const table = await finishedGame();
    await expect(remove(table.id, GROUP, 'not the password')).rejects.toThrow(/invalid group name or password/);

    await call(db, 'ledger_create', { p_id: 'another-group', p_secret: 'password2', p_data: { players: [], sessions: [] } });
    await remove(table.id, 'another-group', 'password2');
    expect(await count('poker_tables', table.id)).toBe(1);
    expect(await listed(table.id)).toBe(true);
  });
});
