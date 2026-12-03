import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Table, call, freshDb, GROUP, queueDeal, rigDeck, SECRET, TEST_SETTINGS } from './harness';

/**
 * Time to think: tables with no limit, a player taking another minute, and
 * the host calling the clock. Also which seats posted the blinds, for the
 * markers on the table. Same set-up as the other scenario files: rigged
 * deck, first button on the lowest seat, a table per test.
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

/** Three players at 5/10: button 0, small blind 1, big blind 2; seat 0 acts first. */
async function threeHanded(turn = 30) {
  const table = await Table.open(db, { turn });
  await queueDeal(db, {}, '');
  for (const s of [0, 1, 2]) await table.sit(s);
  await table.dealNow();
  return table;
}

/** Seconds left on the clock, as the server sees it. */
const left = (v: { deadline: number | null; serverNow: number }) =>
  v.deadline === null ? null : Math.round((v.deadline - v.serverNow) / 1000);

const events = async (table: Table, k: string) => (await table.view()).log.filter((e) => e.k === k);

async function balanced(table: Table) {
  const { boughtIn, accounted } = await table.conservation();
  expect(accounted, 'chips appeared or vanished').toBe(boughtIn);
}

describe('no time limit', () => {
  it('can be chosen for a new table, alongside 10 seconds to 5 minutes', async () => {
    const table = await Table.open(db, { turn: 0 });
    expect((await table.view()).settings.turnSeconds).toBe(0);
    await expect(Table.open(db, { turn: 5 })).rejects.toThrow(/between 10 seconds and 5 minutes, or no limit/);
    await expect(Table.open(db, { turn: 301 })).rejects.toThrow(/or no limit/);
  });

  it('gives a turn no clock, so it never runs out', async () => {
    const table = await threeHanded(0);
    let v = await table.view(0);
    expect(v.toAct).toBe(0);
    expect(v.deadline).toBeNull();
    expect(v.turnStarted).not.toBeNull();
    expect(v.clock).toBe(false);
    expect(v.me?.canExtend).toBe(false);

    // An hour later, still their turn, and nobody was timed out.
    await table.thinkFor(3600);
    v = await table.expireTurn();
    expect(v.toAct).toBe(0);
    expect(await events(table, 'timeout')).toEqual([]);

    v = await table.act(0, 'call', 10);
    expect(v.toAct).toBe(1);
    expect(v.deadline).toBeNull();
    await balanced(table);
  });

  it('still plays for a player who is sitting out', async () => {
    const table = await threeHanded(0);
    await table.act(0, 'call', 10);
    const v = await table.sitOut(1, true);
    // Facing 5 more, the sitting-out small blind folds straight away.
    expect(v.toAct).toBe(2);
    expect(v.seats.find((s) => s.seat === 1)?.folded).toBe(true);
  });

  it('reaches the player thinking when the host switches it off, or back on', async () => {
    const table = await threeHanded(30);
    let v = await table.settings({ turnSeconds: 0 });
    expect(v.toAct).toBe(0);
    expect(v.deadline).toBeNull();

    v = await table.settings({ turnSeconds: 45 });
    expect(left(v)).toBe(45);

    // From one limit to another, the new one starts with the next turn.
    v = await table.settings({ turnSeconds: 60 });
    expect(left(v)).toBe(45);
    v = await table.act(0, 'call', 10);
    expect(v.toAct).toBe(1);
    expect(left(v)).toBe(60);
  });
});

describe('another minute', () => {
  it('is added to the clock of the player whose turn it is, as often as they like', async () => {
    const table = await threeHanded(30);
    let v = await table.view(0);
    expect(v.me?.canExtend).toBe(true);
    expect((await table.view(1)).me?.canExtend).toBe(false);
    const before = v.deadline!;

    v = await table.extend(0);
    expect(v.deadline).toBe(before + 60_000);
    for (let i = 0; i < 5; i++) v = await table.extend(0);
    expect(v.deadline).toBe(before + 6 * 60_000);
    expect(v.me?.canExtend).toBe(true);
    expect((await events(table, 'extend')).map((e) => e.seat)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('only lasts for that turn: the next player starts with the usual time', async () => {
    const table = await threeHanded(30);
    await table.extend(0);
    await table.extend(0);
    const v = await table.act(0, 'call', 10);
    expect(v.toAct).toBe(1);
    expect(left(v)).toBe(30);
  });

  it('is only for your own turn, and only when there is a clock', async () => {
    const table = await threeHanded(30);
    await expect(table.extend(1)).rejects.toThrow(/your own turn/);

    const open = await threeHanded(0);
    await expect(open.extend(0)).rejects.toThrow(/no time limit/);

    // Between hands, nobody's turn.
    const done = await threeHanded(30);
    await done.act(0, 'fold');
    await done.act(1, 'fold');
    expect((await done.view()).phase).toBe('showdown');
    await expect(done.extend(2)).rejects.toThrow(/your own turn/);
  });
});

describe('the host calling the clock', () => {
  it('is for the host only, once the player has had a minute', async () => {
    const table = await threeHanded(0);
    await expect(table.callClock(1)).rejects.toThrow(/Only the host/);
    await expect(table.callClock()).rejects.toThrow(/a minute/);

    await table.thinkFor(61);
    const v = await table.callClock();
    expect(v.clock).toBe(true);
    expect(left(v)).toBe(30);
    const clock = await events(table, 'clock');
    expect(clock).toHaveLength(1);
    expect(clock[0]).toMatchObject({ seat: 0, name: 'P0', by: 'Host' });

    // Twice is the same as once.
    const again = await table.callClock();
    expect(again.deadline).toBe(v.deadline);
    expect(await events(table, 'clock')).toHaveLength(1);
  });

  it('stops the player taking more time', async () => {
    const table = await threeHanded(30);
    await table.extend(0);
    await table.extend(0);
    await table.thinkFor(61);
    // With 2½ minutes on their clock, the host's 30 seconds is all they get.
    const v = await table.callClock();
    expect(left(v)).toBe(30);
    expect((await table.view(0)).me?.canExtend).toBe(false);
    await expect(table.extend(0)).rejects.toThrow(/called the clock/);
  });

  it('never gives a player more time than their own clock had left', async () => {
    const table = await threeHanded(30);
    await table.thinkFor(61);
    await db.query(`update poker_tables set deadline = now() + interval '10 seconds' where id = $1`, [table.id]);
    const v = await table.callClock();
    expect(v.clock).toBe(true);
    expect(left(v)).toBe(10);
  });

  it('runs out like any clock: a fold if there is a bet, and the player sits out', async () => {
    const table = await threeHanded(0);
    await table.thinkFor(61);
    await table.callClock();
    const v = await table.expireTurn();
    const zero = v.seats.find((s) => s.seat === 0)!;
    expect(zero.folded).toBe(true);
    expect(zero.sittingOut).toBe(true);
    expect((await events(table, 'timeout')).map((e) => e.seat)).toEqual([0]);

    // The next player thinks for as long as they like again.
    expect(v.toAct).toBe(1);
    expect(v.clock).toBe(false);
    expect(v.deadline).toBeNull();
    await balanced(table);
  });

  it('is for one turn: the next player can take more time again', async () => {
    const table = await threeHanded(30);
    await table.thinkFor(61);
    await table.callClock();
    const v = await table.act(0, 'call', 10);
    expect(v.toAct).toBe(1);
    expect(v.clock).toBe(false);
    expect(left(v)).toBe(30);
    expect((await table.view(1)).me?.canExtend).toBe(true);
  });

  it('stands when the host switches the time limit back on', async () => {
    const table = await threeHanded(0);
    await table.thinkFor(61);
    const called = await table.callClock();
    const v = await table.settings({ turnSeconds: 120 });
    expect(v.clock).toBe(true);
    expect(v.deadline).toBe(called.deadline);
  });

  it('needs someone to be thinking', async () => {
    const table = await threeHanded(30);
    await table.act(0, 'fold');
    await table.act(1, 'fold');
    await expect(table.callClock()).rejects.toThrow(/Nobody is thinking/);
  });

  it('can be called by a host who is sitting at the table', async () => {
    const table = await Table.open(db, { turn: 0, host: 'p0' });
    await queueDeal(db, {}, '');
    for (const s of [0, 1, 2]) await table.sit(s);
    await table.dealNow();
    await table.act(0, 'call', 10);
    await table.thinkFor(90);
    const v = await table.callClock(0);
    expect(v.clock).toBe(true);
    expect(v.toAct).toBe(1);
  });
});

describe('who posted the blinds', () => {
  it('three-handed: the two players after the button, moving round each hand', async () => {
    const table = await threeHanded();
    let v = await table.view();
    expect([v.button, v.sbSeat, v.bbSeat]).toEqual([0, 1, 2]);
    await table.act(0, 'fold');
    await table.act(1, 'fold');
    v = await table.dealNow();
    expect([v.button, v.sbSeat, v.bbSeat]).toEqual([1, 2, 0]);
  });

  it('heads-up: the button posts the small blind', async () => {
    const table = await Table.open(db);
    await queueDeal(db, {}, '');
    for (const s of [0, 1]) await table.sit(s);
    const v = await table.dealNow();
    expect([v.button, v.sbSeat, v.bbSeat]).toEqual([0, 0, 1]);
  });

  it('a single blind: no small blind, and the blind is the player after the button', async () => {
    const table = await Table.open(db, { small: 0, big: 10 });
    await queueDeal(db, {}, '');
    for (const s of [0, 1, 2]) await table.sit(s);
    const v = await table.dealNow();
    expect([v.button, v.sbSeat, v.bbSeat]).toEqual([0, null, 1]);
  });

  it('skips empty seats', async () => {
    const table = await Table.open(db);
    await queueDeal(db, {}, '');
    for (const s of [0, 2, 4]) await table.sit(s);
    const v = await table.dealNow();
    expect([v.button, v.sbSeat, v.bbSeat]).toEqual([0, 2, 4]);
  });
});

describe('a new table', () => {
  it('lists its time to act, no limit included', async () => {
    const res = await call<{ id: string }>(db, 'poker_create', {
      p_group: GROUP, p_secret: SECRET, p_settings: { ...TEST_SETTINGS, name: 'Slow game', turnSeconds: 0 },
      p_player_id: 'host', p_name: 'Host',
    });
    const list = await call<{ tables: { id: string; turnSeconds?: number; settings?: { turnSeconds: number } }[] }>(
      db, 'poker_list', { p_group: GROUP, p_secret: SECRET },
    );
    const row = list.tables.find((t) => t.id === res.id);
    expect(row).toBeDefined();
    expect(row?.turnSeconds ?? row?.settings?.turnSeconds).toBe(0);
  });
});
