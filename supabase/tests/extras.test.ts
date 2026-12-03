import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Table, cards, freshDb, queueDeal, rigDeck } from './harness';

/**
 * Actions queued before your turn, and turning your cards over after a hand.
 * Same set-up as the other scenario files: rigged deck, first button on the
 * lowest seat, a table per test.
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

async function balanced(table: Table) {
  const { boughtIn, accounted } = await table.conservation();
  expect(accounted, 'chips appeared or vanished').toBe(boughtIn);
}

/** Three players at 5/10: button 0, small blind 1, big blind 2; seat 0 acts first. */
async function threeHanded(holes: Record<number, string> = {}, board = '') {
  const table = await Table.open(db);
  await queueDeal(db, holes, board);
  for (const s of [0, 1, 2]) await table.sit(s);
  await table.dealNow();
  return table;
}

const actionsOf = async (table: Table, seat: number) =>
  (await table.view()).log.filter((e) => e.seat === seat && ['fold', 'check', 'call', 'bet', 'raise'].includes(e.k)).map((e) => e.k);

describe('lining up an action', () => {
  it('plays "call" the moment the turn comes, with no wait', async () => {
    const table = await threeHanded();
    let v = await table.preAction(1, 'call', 5);
    expect(v.me?.preAction).toEqual({ kind: 'call', amount: 5 });
    // Only the player who queued it can see it.
    expect((await table.view(2)).me?.preAction).toBeNull();
    v = await table.act(0, 'call', 10);
    // Seat 1 has called already; it's the big blind's turn.
    expect(v.toAct).toBe(2);
    expect(await actionsOf(table, 1)).toEqual(['call']);
    expect((await table.view(1)).me?.preAction).toBeNull();
    await balanced(table);
  });

  it('drops "call" if the bet has moved, and leaves the decision to the player', async () => {
    const table = await threeHanded();
    await table.preAction(1, 'call', 5);
    const v = await table.act(0, 'raise', 30);
    expect(v.toAct).toBe(1);
    expect(await actionsOf(table, 1)).toEqual([]);
    const one = await table.view(1);
    expect(one.me).toMatchObject({ isTurn: true, preAction: null, toCall: 25 });
  });

  it('calls any bet with "call any", all-in included', async () => {
    const table = await threeHanded();
    await table.preAction(1, 'callany');
    await table.act(0, 'raise', 1000);
    expect(await actionsOf(table, 1)).toEqual(['call']);
    const v = await table.view();
    expect(v.seats.find((s) => s.seat === 1)).toMatchObject({ allIn: true, stack: 0 });
    await balanced(table);
  });

  it('checks or folds with "check/fold", and only checks with "check"', async () => {
    const table = await threeHanded();
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    // Flop: seat 1 first, then 2, then 0.
    await table.preAction(2, 'checkfold');
    await table.preAction(0, 'check');
    await table.act(1, 'check');
    expect(await actionsOf(table, 2)).toEqual(['check', 'check']);
    expect(await actionsOf(table, 0)).toEqual(['call', 'check']);
    expect((await table.view()).phase).toBe('turn');
    // Turn: queued actions are spent; now a bet comes and "check" won't do.
    await table.preAction(2, 'checkfold');
    await table.preAction(0, 'check');
    let v = await table.act(1, 'raise', 20);
    expect(await actionsOf(table, 2)).toEqual(['check', 'check', 'fold']);
    expect(v.toAct).toBe(0);
    v = await table.view(0);
    expect(v.me).toMatchObject({ isTurn: true, preAction: null, toCall: 20 });
    await balanced(table);
  });

  it('lasts one round of betting', async () => {
    const table = await threeHanded();
    await table.act(0, 'call', 10);
    // Seat 0 lines up "call any" in case of a raise -- which never comes.
    await table.preAction(0, 'callany');
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    let v = await table.view(0);
    expect(v.phase).toBe('flop');
    expect(v.me?.preAction).toBeNull();
    // On the flop a bet comes round to seat 0, who decides afresh.
    await table.act(1, 'raise', 50);
    await table.act(2, 'fold');
    v = await table.view(0);
    expect(v.toAct).toBe(0);
    expect(v.me).toMatchObject({ isTurn: true, toCall: 50 });
    expect(await actionsOf(table, 0)).toEqual(['call']);
  });

  it('can be cleared, and refuses what makes no sense', async () => {
    const table = await threeHanded();
    await table.preAction(1, 'checkfold');
    expect((await table.preAction(1, null)).me?.preAction).toBeNull();
    await expect(table.preAction(0, 'check')).rejects.toThrow(/your turn/);
    await expect(table.preAction(1, 'call', 10)).rejects.toThrow(/bet changed/);
    await expect(table.preAction(1, 'shove')).rejects.toThrow(/Unknown/);
    await table.act(0, 'fold');
    await expect(table.preAction(0, 'check')).rejects.toThrow(/in a hand/);
  });

  it('gives way to sitting out', async () => {
    const table = await threeHanded();
    await table.preAction(1, 'callany');
    await table.sitOut(1, true);
    await table.act(0, 'raise', 30);
    // Sitting out folds to the raise rather than calling it.
    expect(await actionsOf(table, 1)).toEqual(['fold']);
  });
});

describe('showing your cards', () => {
  it('lets a player who took the pot uncalled show what they had', async () => {
    const table = await threeHanded({ 0: '7c 2d', 1: 'Ks Kd', 2: 'Qs Js' });
    await table.act(0, 'raise', 100);
    await table.act(1, 'fold');
    let v = await table.act(2, 'fold');
    expect(v.phase).toBe('showdown');
    expect((await table.view(0)).me?.canShow).toBe(true);
    v = await table.show(0);
    expect(v.lastResult?.flipped).toEqual([{ seat: 0, name: 'P0', cards: cards('7c 2d') }]);
    expect(v.me?.canShow).toBe(false);
    // Everyone sees them, along with the log line.
    const watcher = await table.view();
    expect(watcher.lastResult?.flipped?.[0].cards).toEqual(cards('7c 2d'));
    expect(watcher.log.some((e) => e.k === 'flip' && e.seat === 0)).toBe(true);
  });

  it('lets someone who folded show too, and nobody else’s cards come with it', async () => {
    const table = await threeHanded({ 0: '7c 2d', 1: 'Ks Kd', 2: 'Qs Js' });
    await table.act(0, 'raise', 100);
    await table.act(1, 'fold');
    await table.act(2, 'fold');
    const v = await table.show(1);
    expect(v.lastResult?.flipped).toEqual([{ seat: 1, name: 'P1', cards: cards('Ks Kd') }]);
    expect(JSON.stringify(v)).not.toContain(JSON.stringify(cards('Qs Js')));
    // Showing twice is harmless.
    expect((await table.show(1)).lastResult?.flipped).toHaveLength(1);
  });

  it('isn’t offered for hands already shown down', async () => {
    const table = await threeHanded({ 0: '7c 2d', 1: 'Ks Kd', 2: 'Qs Js' }, '3c 4d 8h 9s Th');
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    for (let i = 0; i < 9; i++) await table.actNext('check');
    const v = await table.view(2);
    expect(v.phase).toBe('showdown');
    expect(v.me?.canShow).toBe(false);
  });

  it('only works once the hand is over, and holds the next deal a moment', async () => {
    const table = await threeHanded();
    await expect(table.show(0)).rejects.toThrow(/once the hand is over/);
    await table.act(0, 'fold');
    await db.query(`update poker_tables set next_hand_at = now() + interval '1 second' where id = $1`, [table.id]);
    const v = await table.act(1, 'fold');
    const shown = await table.show(1);
    expect(shown.nextHandAt! - shown.serverNow).toBeGreaterThan(2000);
    expect(v.phase).toBe('showdown');
  });

  it('can’t be used by someone who wasn’t dealt in', async () => {
    const table = await threeHanded();
    await table.sit(3);
    await table.act(0, 'fold');
    await table.act(1, 'fold');
    await expect(table.show(3)).rejects.toThrow(/weren't dealt/);
  });
});
