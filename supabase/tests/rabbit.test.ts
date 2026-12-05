import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GROUP, SECRET, Table, call, cards, freshDb, queueDeal, rigDeck, type Settings, type TableState } from './harness';

/**
 * Showing the rest of the board after everyone folds ("rabbit hunting"):
 * never, always, or when a player asks. Same set-up as the other scenario
 * files: rigged deck, first button on the lowest seat, a table per test.
 * Cards queued for the board and not needed by the hand are what would
 * have come.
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

const HOLES = { 0: '7c 2d', 1: 'Ks Kd', 2: 'Qs Js' };
const BOARD = '3c 4d 8h 9s Th';

/** Three players at 5/10: button 0, small blind 1, big blind 2; seat 0 acts first. */
async function threeHanded(rabbitHunt: Settings['rabbitHunt'], board = BOARD) {
  const table = await Table.open(db, rabbitHunt ? { rabbitHunt } : {});
  await queueDeal(db, HOLES, board);
  for (const s of [0, 1, 2]) await table.sit(s);
  await table.dealNow();
  return table;
}

/** Everyone limps, and on the flop seat 1 bets and the others fold. */
async function foldOnTheFlop(table: Table): Promise<TableState> {
  await table.act(0, 'call', 10);
  await table.act(1, 'call', 5);
  await table.act(2, 'check');
  await table.act(1, 'raise', 20);
  await table.act(2, 'fold');
  return table.act(0, 'fold');
}

/** Checked to the river, where seat 1 bets and the others fold. */
async function foldOnTheRiver(table: Table): Promise<TableState> {
  await table.act(0, 'call', 10);
  await table.act(1, 'call', 5);
  await table.act(2, 'check');
  for (let i = 0; i < 6; i++) await table.actNext('check');
  await table.act(1, 'raise', 20);
  await table.act(2, 'fold');
  return table.act(0, 'fold');
}

const rabbitEvents = (v: TableState) => v.log.filter((e) => e.k === 'rabbit');

describe('showing the rest of the board', () => {
  it('is off unless the host turns it on', async () => {
    const table = await threeHanded(undefined);
    expect((await table.view()).settings.rabbitHunt).toBe('never');
    const v = await foldOnTheFlop(table);
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.rabbit).toBeUndefined();
    for (const s of [0, 1, 2]) expect((await table.view(s)).me?.canRabbit).toBe(false);
    await expect(table.rabbit(0)).rejects.toThrow(/doesn't show the rest of the board/);
    expect(rabbitEvents(await table.view())).toEqual([]);
  });

  it('always: turns over what would have come, for everyone, and changes nothing', async () => {
    const table = await threeHanded('always');
    const v = await foldOnTheFlop(table);
    expect(v.lastResult?.board).toEqual(cards('3c 4d 8h'));
    expect(v.lastResult?.uncontested).toEqual({ seat: 1, name: 'P1' });
    // The turn and river, exactly as they would have come.
    expect(v.lastResult?.rabbit).toEqual(cards('9s Th'));
    // The pot is what it would have been anyway: 10 each before the flop,
    // and the uncalled 20 back to the bettor.
    expect(v.lastResult?.pots).toEqual([{ amount: 30, seats: [1], names: ['P1'], hand: null, run: null }]);
    expect(await table.stacks()).toEqual({ 0: 990, 1: 1020, 2: 990 });
    // Everyone sees the same cards, and nobody is offered a button for it.
    for (const s of [0, 1, 2, null]) {
      const mine = await table.view(s);
      expect(mine.lastResult?.rabbit).toEqual(cards('9s Th'));
      if (mine.me) expect(mine.me.canRabbit).toBe(false);
    }
    const events = rabbitEvents(await table.view());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: null, cards: cards('9s Th') });
    await balanced(table);
  });

  it('always: holds the next deal a couple of seconds for the cards to turn over', async () => {
    const table = await threeHanded('always');
    const v = await foldOnTheFlop(table);
    // The table's 5 seconds, and 2 more.
    expect(v.nextHandAt! - v.serverNow).toBeGreaterThan(6_000);
    expect(v.nextHandAt! - v.serverNow).toBeLessThanOrEqual(7_100);
  });

  it('always: shows the whole board when everyone folds before the flop', async () => {
    const table = await threeHanded('always');
    await table.act(0, 'fold');
    const v = await table.act(1, 'fold');
    expect(v.lastResult?.board).toEqual([]);
    expect(v.lastResult?.rabbit).toEqual(cards(BOARD));
  });

  it('always: never deals a card anyone was holding, folded hands included', async () => {
    // Nothing queued for the board: the rest comes from the cards left.
    const table = await threeHanded('always', '');
    await table.act(0, 'fold');
    const v = await table.act(1, 'fold');
    const rabbit = v.lastResult?.rabbit ?? [];
    expect(rabbit).toHaveLength(5);
    const held = Object.values(HOLES).flatMap((h) => cards(h));
    expect(new Set([...rabbit, ...held]).size).toBe(rabbit.length + held.length);
  });

  it('always: has nothing to show when everyone folds on the river', async () => {
    const table = await threeHanded('always');
    const v = await foldOnTheRiver(table);
    expect(v.lastResult?.board).toHaveLength(5);
    expect(v.lastResult?.rabbit).toBeUndefined();
    expect(rabbitEvents(v)).toEqual([]);
    // No extra wait, either.
    expect(v.nextHandAt! - v.serverNow).toBeLessThanOrEqual(5_100);
  });

  it('is never drawn for a hand that went to a showdown', async () => {
    const table = await threeHanded('always');
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    for (let i = 0; i < 9; i++) await table.actNext('check');
    const v = await table.view();
    expect(v.lastResult?.shown.length).toBe(3);
    expect(v.lastResult?.rabbit).toBeUndefined();
  });

  it('when asked: anyone sitting at the table can turn it over for everyone', async () => {
    const table = await threeHanded('ask');
    // Someone who sat down during the hand can ask too.
    await table.sit(3);
    const v = await foldOnTheFlop(table);
    expect(v.lastResult?.rabbit).toBeUndefined();
    for (const s of [0, 1, 2, 3]) expect((await table.view(s)).me?.canRabbit).toBe(true);
    // Nothing for anyone to see until somebody asks.
    expect(JSON.stringify(await table.view(1))).not.toContain(JSON.stringify(cards('9s Th')));

    const asked = await table.rabbit(3);
    expect(asked.lastResult?.rabbit).toEqual(cards('9s Th'));
    expect(asked.me?.canRabbit).toBe(false);
    const watcher = await table.view();
    expect(watcher.lastResult?.rabbit).toEqual(cards('9s Th'));
    expect(rabbitEvents(watcher)).toEqual([expect.objectContaining({ name: 'P3', cards: cards('9s Th') })]);
    for (const s of [0, 1, 2]) expect((await table.view(s)).me?.canRabbit).toBe(false);

    // A second tap -- or two phones at once -- changes nothing.
    const again = await table.rabbit(0);
    expect(again.lastResult?.rabbit).toEqual(cards('9s Th'));
    expect(rabbitEvents(await table.view())).toHaveLength(1);
    await balanced(table);
  });

  it('when asked: holds the next deal a few seconds so people can look', async () => {
    const table = await threeHanded('ask');
    await foldOnTheFlop(table);
    await db.query(`update poker_tables set next_hand_at = now() + interval '1 second' where id = $1`, [table.id]);
    const v = await table.rabbit(0);
    expect(v.nextHandAt! - v.serverNow).toBeGreaterThan(3_000);
  });

  it('when asked: only after a hand everyone folded, before the next one, with cards still to come', async () => {
    let table = await threeHanded('ask');
    await expect(table.rabbit(0)).rejects.toThrow(/Too late|only shown after/);
    // A showdown: everything is out already.
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    for (let i = 0; i < 9; i++) await table.actNext('check');
    expect((await table.view(0)).me?.canRabbit).toBe(false);
    await expect(table.rabbit(0)).rejects.toThrow(/only shown after a hand everyone folded/);

    // Folded on the river: nothing left to show.
    table = await threeHanded('ask');
    await foldOnTheRiver(table);
    expect((await table.view(0)).me?.canRabbit).toBe(false);
    await expect(table.rabbit(0)).rejects.toThrow(/whole board is already out/);

    // A tap that arrives once the next hand has been dealt.
    table = await threeHanded('ask');
    await foldOnTheFlop(table);
    await table.dealNow();
    expect((await table.view()).phase).toBe('preflop');
    await expect(table.rabbit(0)).rejects.toThrow(/Too late/);
  });

  it('when asked: only by someone sitting at the table', async () => {
    const table = await threeHanded('ask');
    await foldOnTheFlop(table);
    const watcher = await table.view(null);
    expect(watcher.me).toBeNull();
    await expect(
      call(db, 'poker_rabbit', { p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: 'not-a-seat' }),
    ).rejects.toThrow(/not sitting at this table/);
  });

  it('starts every hand afresh: the cards drawn go back in the deck', async () => {
    const table = await threeHanded('always');
    await foldOnTheFlop(table);
    // The next hand deals the same cards again: nothing is held back.
    await queueDeal(db, { 0: '9s Th', 1: 'Ks Kd', 2: 'Qs Js' }, '');
    const v = await table.dealNow();
    expect(v.phase).toBe('preflop');
    expect(v.handNo).toBe(2);
    expect(v.lastResult).toBeNull();
    expect((await table.view(0)).me?.cards).toEqual(cards('9s Th'));
    const { rows } = await db.query<{ rabbit_cards: number[] }>('select rabbit_cards from poker_tables where id = $1', [table.id]);
    expect(rows[0].rabbit_cards).toEqual([]);
  });
});

describe('the host’s setting for it', () => {
  it('can be chosen when the table is opened, and changed at any time', async () => {
    const table = await Table.open(db, { rabbitHunt: 'ask' });
    expect((await table.view()).settings.rabbitHunt).toBe('ask');
    await table.sit(0);
    await table.sit(1);
    await table.dealNow();
    // Mid-hand it applies straight away: it only matters once a hand is over.
    const v = await table.settings({ rabbitHunt: 'always' });
    expect(v.settings.rabbitHunt).toBe('always');
    expect(v.pending).toBeNull();
    const changed = v.log.filter((e) => e.k === 'settings').pop();
    expect(changed?.changes).toEqual({ rabbitHunt: 'always' });
  });

  it('is kept when an older app changes something else', async () => {
    const table = await Table.open(db, { rabbitHunt: 'always' });
    // Everything the form of an app from before 1.7 sends: no rabbitHunt.
    const old: Partial<Settings> = { ...(await table.view()).settings };
    delete old.rabbitHunt;
    const v = await table.settings({ ...old, dealDelay: 10 });
    expect(v.settings).toMatchObject({ rabbitHunt: 'always', dealDelay: 10 });
  });

  it('starts as never for a table opened by an older app', async () => {
    const res = await call<{ id: string }>(db, 'poker_create', {
      p_group: GROUP,
      p_secret: SECRET,
      p_settings: {
        name: 'Old app', smallBlind: 5, bigBlind: 10, buyIn: 1000, maxSeats: 6,
        turnSeconds: 30, anyRaise: false, runTwice: true, autoDeal: true, dealDelay: 5,
      },
      p_player_id: 'old',
      p_name: 'Old',
    });
    const v = await call<TableState>(db, 'poker_view', { p_group: GROUP, p_secret: SECRET, p_table: res.id });
    expect(v.settings.rabbitHunt).toBe('never');
  });

  it('turns down anything but never, always or ask', async () => {
    const table = await Table.open(db);
    await expect(table.settings({ rabbitHunt: 'sometimes' as never })).rejects.toThrow(/settings don't look right/);
    await expect(Table.open(db, { rabbitHunt: 'yes' as never })).rejects.toThrow(/settings don't look right/);
  });

  it('switched off after a hand, takes the button away', async () => {
    const table = await threeHanded('ask');
    await foldOnTheFlop(table);
    expect((await table.view(0)).me?.canRabbit).toBe(true);
    await table.settings({ rabbitHunt: 'never' });
    expect((await table.view(0)).me?.canRabbit).toBe(false);
    await expect(table.rabbit(0)).rejects.toThrow(/doesn't show the rest of the board/);
  });
});
