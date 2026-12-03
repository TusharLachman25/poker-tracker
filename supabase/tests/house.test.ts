import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GROUP, SECRET, Table, call, cards, freshDb, queueDeal, rigDeck, type TableState } from './harness';

/**
 * House rules and the host: a single blind, raises of any size, the host's
 * controls (settings, dealing, pausing, ending), and running it twice.
 *
 * As in engine.test.ts the deck is rigged, the first button is the lowest
 * seat, and every test plays at a table of its own. Tables here are hosted by
 * player "host" unless a test says otherwise; the host needn't sit down.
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

async function seat(table: Table, seats: number[], holes: Record<number, string> = {}, board = '') {
  await queueDeal(db, holes, board);
  for (const s of seats) await table.sit(s);
}

describe('a single blind', () => {
  it('has the player after the button post it, heads-up too, and act last before the flop', async () => {
    const table = await Table.open(db, { small: 0, big: 10 });
    await seat(table, [0, 1]);
    const s = await table.dealNow();
    expect(s.button).toBe(0);
    expect(s.seats.map((x) => x.bet)).toEqual([0, 10]);
    expect(s.log.filter((e) => e.k === 'sb')).toEqual([]);
    // The button acts first and has the whole blind to call.
    expect(s.toAct).toBe(0);
    expect((await table.view(0)).me).toMatchObject({ toCall: 10, minRaiseTo: 20 });
    await table.act(0, 'call', 10);
    // The blind gets its option.
    expect((await table.view(1)).me).toMatchObject({ isTurn: true, canCheck: true, canRaise: true });
    await table.act(1, 'check');
    const flop = await table.view();
    expect(flop.phase).toBe('flop');
    expect(flop.pot).toBe(20);
    expect(flop.toAct).toBe(1);
    await balanced(table);
  });

  it('works the same way three-handed', async () => {
    const table = await Table.open(db, { small: 0, big: 10 });
    await seat(table, [0, 1, 2]);
    const s = await table.dealNow();
    expect(s.seats.map((x) => x.bet)).toEqual([0, 10, 0]);
    expect(s.toAct).toBe(2);
    await table.act(2, 'call', 10);
    await table.act(0, 'call', 10);
    await table.act(1, 'check');
    expect((await table.view()).phase).toBe('flop');
    // Check it down; then the button and the blind move on one seat.
    for (let i = 0; i < 9; i++) await table.actNext('check');
    expect((await table.view()).phase).toBe('showdown');
    const next = await table.dealNow();
    expect(next.button).toBe(1);
    expect(next.seats.map((x) => x.bet)).toEqual([0, 0, 10]);
    expect(next.toAct).toBe(0);
    await balanced(table);
  });

  it('gives the blind a walk when everyone folds to it: its blind back, no pot', async () => {
    const table = await Table.open(db, { small: 0, big: 10 });
    await seat(table, [0, 1, 2]);
    await table.dealNow();
    await table.act(2, 'fold');
    const v = await table.act(0, 'fold');
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots).toEqual([]);
    expect(v.lastResult).toMatchObject({ uncontested: { seat: 1, name: 'P1' } });
    expect(v.log.some((e) => e.k === 'walk' && e.name === 'P1')).toBe(true);
    expect(await table.stacks()).toEqual({ 0: 1000, 1: 1000, 2: 1000 });
  });
});

describe('raises of any size', () => {
  it('lets a raise add as little as a cent, and every raise reopens the betting', async () => {
    const table = await Table.open(db, { anyRaise: true });
    await seat(table, [0, 1, 2]);
    await table.dealNow();
    expect((await table.view(0)).me).toMatchObject({ minRaiseTo: 11 });
    await table.act(0, 'raise', 11);
    expect((await table.view(1)).me).toMatchObject({ toCall: 6, minRaiseTo: 12 });
    await table.act(1, 'raise', 12);
    await table.act(2, 'call', 2);
    // Seat 0 raised to 11 and faces 12: a raise of one cent, and they may
    // raise again, which the standard rule would never allow.
    expect((await table.view(0)).me).toMatchObject({ toCall: 1, canRaise: true, minRaiseTo: 13 });
    await table.act(0, 'raise', 13);
    await table.act(1, 'call', 1);
    await table.act(2, 'call', 1);
    const flop = await table.view();
    expect(flop.phase).toBe('flop');
    // The smallest bet after the flop is a cent too.
    expect((await table.view(flop.toAct!)).me).toMatchObject({ canRaise: true, minRaiseTo: 1 });
    await table.actNext('raise', 1);
    await balanced(table);
  });

  it('keeps the usual minimum when the rule is off', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1, 2]);
    await table.dealNow();
    await expect(table.act(0, 'raise', 11)).rejects.toThrow(/isn't allowed/);
  });
});

describe('the host', () => {
  it('is the only one who can change the table, pause it, deal or end it', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await table.dealNow();
    await expect(table.settings({ turnSeconds: 60 }, 0)).rejects.toThrow(/Only the host/);
    await expect(table.end(true, 1)).rejects.toThrow(/Only the host/);
    await expect(table.pause(true, 0)).rejects.toThrow(/Only the host/);
    await expect(table.deal(0)).rejects.toThrow(/Only the host/);
    await expect(
      call(db, 'poker_end', { p_group: GROUP, p_secret: SECRET, p_table: table.id, p_end: true, p_token: null, p_host_token: 'guess' }),
    ).rejects.toThrow(/Only the host/);
    // The host's phone can.
    const v = await table.settings({ turnSeconds: 60 });
    expect(v.settings.turnSeconds).toBe(60);
    expect(v.isHost).toBe(true);
    expect((await table.view(0)).isHost).toBe(false);
  });

  it('is the host player from any phone they sit at', async () => {
    const table = await Table.open(db, { host: 'ana' });
    await table.sit(0, 'Ana', 'ana');
    await table.sit(1, 'Ben', 'ben');
    expect((await table.view(0)).isHost).toBe(true);
    expect((await table.view(1)).isHost).toBe(false);
    const v = await table.settings({ name: 'Ana’s game' }, 0);
    expect(v.name).toBe('Ana’s game');
    expect(v.host).toMatchObject({ playerId: 'ana', name: 'ANA', away: false });
  });

  it('changes blinds, buy-in and the raise rule from the next hand, and the rest straight away', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1, 2]);
    await table.dealNow();
    let v = await table.settings({ smallBlind: 10, bigBlind: 20, anyRaise: true, turnSeconds: 45, buyIn: 2000 });
    expect(v.pending).toEqual({ smallBlind: 10, bigBlind: 20, anyRaise: true, buyIn: 2000 });
    expect(v.settings).toMatchObject({ smallBlind: 10, bigBlind: 20, anyRaise: true, turnSeconds: 45, buyIn: 2000 });
    // This hand keeps 5/10, its buy-in and the usual minimum raise...
    expect([v.bigBlind, v.buyIn]).toEqual([10, 1000]);
    expect((await table.view(0)).me?.minRaiseTo).toBe(20);
    // ...but the clock has changed already.
    await table.act(0, 'call', 10);
    v = await table.view();
    expect(Math.round((v.deadline! - v.serverNow) / 1000)).toBe(45);
    const change = v.log.find((e) => e.k === 'settings');
    expect(change).toMatchObject({ later: true, name: 'Host' });
    expect(change?.changes).toMatchObject({ smallBlind: 10, bigBlind: 20, anyRaise: true, turnSeconds: 45, buyIn: 2000 });

    await table.act(1, 'fold');
    await table.act(2, 'fold');
    v = await table.dealNow();
    expect(v.pending).toBeNull();
    expect([v.smallBlind, v.bigBlind, v.anyRaise, v.buyIn]).toEqual([10, 20, true, 2000]);
    expect(v.seats.map((x) => x.bet).sort((a, b) => a - b)).toEqual([0, 10, 20]);
    await balanced(table);
  });

  it('can lower the stakes mid-hand without the new buy-in undercutting the old blind', async () => {
    const table = await Table.open(db, { small: 25, big: 50, buyIn: 2000 });
    await seat(table, [0, 1]);
    await table.dealNow();
    // Down to 1/2 with a 20 buy-in: fine for the next hand, though 20 is
    // less than this hand's big blind of 50.
    const v = await table.settings({ smallBlind: 1, bigBlind: 2, buyIn: 20 });
    expect(v.pending).toEqual({ smallBlind: 1, bigBlind: 2, anyRaise: false, buyIn: 20 });
    await table.act(0, 'fold');
    const next = await table.dealNow();
    expect([next.smallBlind, next.bigBlind, next.buyIn]).toEqual([1, 2, 20]);
    await balanced(table);
  });

  it('can take a pending change back before it starts', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await table.dealNow();
    await table.settings({ smallBlind: 10, bigBlind: 20 });
    const v = await table.settings({ smallBlind: 5, bigBlind: 10 });
    expect(v.pending).toBeNull();
  });

  it('turns down settings that make no sense, saying why', async () => {
    const table = await Table.open(db);
    await table.sit(4);
    await expect(table.settings({ smallBlind: 20, bigBlind: 10 })).rejects.toThrow(/big blind can't be smaller/);
    await expect(table.settings({ buyIn: 5 })).rejects.toThrow(/at least the big blind/);
    await expect(table.settings({ turnSeconds: 5 })).rejects.toThrow(/between 10 seconds/);
    await expect(table.settings({ dealDelay: 1 })).rejects.toThrow(/between 2 and 60/);
    await expect(table.settings({ name: '  ' })).rejects.toThrow(/name/);
    // Seat 4 is taken, so the table can't shrink to four seats.
    await expect(table.settings({ maxSeats: 4 })).rejects.toThrow(/sitting in a seat that would go/);
    expect((await table.settings({ maxSeats: 5 })).maxSeats).toBe(5);
  });

  it('hands the table to the next player when the host leaves', async () => {
    const table = await Table.open(db, { host: 'ana' });
    await table.sit(0, 'Ana', 'ana');
    await table.sit(1, 'Ben', 'ben');
    await table.sit(2, 'Cy', 'cy');
    await table.leave(0);
    const v = await table.view(1);
    expect(v.host).toMatchObject({ playerId: 'ben', name: 'Ben' });
    expect(v.isHost).toBe(true);
    // The phone that opened the table isn't the host any more.
    await expect(table.settings({ turnSeconds: 60 })).rejects.toThrow(/Only the host/);
    expect((await table.settings({ turnSeconds: 60 }, 1)).settings.turnSeconds).toBe(60);
    expect(v.log.some((e) => e.k === 'host' && e.name === 'Ben')).toBe(true);
  });

  it('can be taken over once the host has gone quiet', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await expect(table.claimHost(0)).rejects.toThrow(/still here/);
    await db.query(`update poker_tables set host_seen = now() - interval '3 minutes' where id = $1`, [table.id]);
    expect((await table.view(0)).host.away).toBe(true);
    const v = await table.claimHost(0);
    expect(v.isHost).toBe(true);
    expect(v.host).toMatchObject({ playerId: 'p0', away: false });
    await expect(table.settings({ turnSeconds: 60 })).rejects.toThrow(/Only the host/);
  });

  it('is seen as away only while nobody hears from them', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await db.query(`update poker_tables set host_seen = now() - interval '3 minutes' where id = $1`, [table.id]);
    // The host's phone checks in, which is enough to count as here.
    await call(db, 'poker_view', {
      p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: null, p_known: null, p_host_token: table.hostToken,
    });
    expect((await table.view(0)).host.away).toBe(false);
    const quiet = await table.view(0);
    const again = await call<{ same: boolean; hostAway: boolean }>(db, 'poker_view', {
      p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: table.token(0), p_known: quiet.version, p_host_token: null,
    });
    expect(again).toMatchObject({ same: true, hostAway: false });
  });
});

describe('dealing', () => {
  it('waits for the host at a table where the host deals', async () => {
    const table = await Table.open(db, { autoDeal: false });
    await seat(table, [0, 1]);
    let v = await table.view();
    expect(v.phase).toBe('waiting');
    expect(v.nextHandAt).toBeNull();
    await expect(table.deal(0)).rejects.toThrow(/Only the host/);
    v = await table.deal();
    expect(v.phase).toBe('preflop');
    expect(v.handNo).toBe(1);
    await expect(table.deal()).rejects.toThrow(/already being played/);
    v = await table.act(0, 'fold');
    expect(v.phase).toBe('showdown');
    expect(v.nextHandAt).toBeNull();
    v = await table.deal();
    expect(v.handNo).toBe(2);
  });

  it('needs two players with chips to deal', async () => {
    const table = await Table.open(db, { autoDeal: false });
    await table.sit(0);
    await expect(table.deal()).rejects.toThrow(/Two players/);
  });

  it('starts or stops the countdown when the host switches how hands are dealt', async () => {
    const table = await Table.open(db, { dealDelay: 8 });
    await seat(table, [0, 1]);
    await table.dealNow();
    let v = await table.act(0, 'fold');
    expect(v.nextHandAt).not.toBeNull();
    v = await table.settings({ autoDeal: false });
    expect(v.nextHandAt).toBeNull();
    v = await table.settings({ autoDeal: true });
    expect(Math.round((v.nextHandAt! - v.serverNow) / 1000)).toBe(8);
  });

  it('uses the host’s pause between hands', async () => {
    const table = await Table.open(db, { dealDelay: 12 });
    await seat(table, [0, 1]);
    await table.dealNow();
    const v = await table.act(0, 'fold');
    expect(Math.round((v.nextHandAt! - v.serverNow) / 1000)).toBe(12);
  });

  it('stops dealing while paused and picks up again when resumed', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await table.dealNow();
    let v = await table.pause(true);
    expect(v.paused).toBe(true);
    // The hand in play carries on and finishes...
    v = await table.act(0, 'fold');
    expect(v.phase).toBe('showdown');
    // ...but nothing new is dealt.
    expect(v.nextHandAt).toBeNull();
    v = await table.pause(false);
    expect(v.paused).toBe(false);
    expect(v.nextHandAt).not.toBeNull();
    expect(v.log.map((e) => e.k)).toEqual(expect.arrayContaining(['paused', 'resumed']));
  });

  it('closes once the last hand is over, at a table where the host deals', async () => {
    const table = await Table.open(db, { autoDeal: false });
    await seat(table, [0, 1]);
    await table.deal();
    await table.end(true);
    let v = await table.act(0, 'fold');
    // The result stays up for a moment before the table closes.
    expect(v.phase).toBe('showdown');
    expect(v.nextHandAt).not.toBeNull();
    await expect(table.deal()).rejects.toThrow(/ending the game/);
    v = await table.dealNow();
    expect(v.phase).toBe('closed');
  });

  it('ends at once between hands, even while the next deal is counting down', async () => {
    const table = await Table.open(db);
    await seat(table, [0, 1]);
    await table.dealNow();
    let v = await table.act(0, 'fold');
    expect(v.nextHandAt).not.toBeNull();
    v = await table.end(true);
    expect(v.phase).toBe('closed');
    expect(v.entries.reduce((sum, e) => sum + e.cashedOut - e.boughtIn, 0)).toBe(0);
  });

  it('goes back to waiting for the host if they take the ending back', async () => {
    const table = await Table.open(db, { autoDeal: false });
    await seat(table, [0, 1]);
    await table.deal();
    await table.end(true);
    await table.act(0, 'fold');
    const v = await table.end(false);
    expect(v.nextHandAt).toBeNull();
    expect(v.phase).toBe('showdown');
  });
});

describe('running it twice', () => {
  async function allIn(
    holes: Record<number, string>,
    board: string,
    opts: { stacks?: Record<number, number> } = {},
  ): Promise<{ table: Table; v: TableState }> {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1], holes, board);
    for (const [s, stack] of Object.entries(opts.stacks ?? {})) await table.setStack(Number(s), stack);
    await table.dealNow();
    await table.act(0, 'raise', 1000);
    const v = await table.act(1, 'call', 990);
    return { table, v };
  }

  it('asks everyone all-in, with the hands face up, and splits every pot when all say yes', async () => {
    // Aces win the first board; the second gives the kings a set.
    const { table, v } = await allIn({ 0: 'As Ad', 1: 'Ks Kd' }, '2c 7d 9h Jc 3s Kh 4c 8d Tc 5h');
    expect(v.phase).toBe('decide');
    expect(v.board).toEqual([]);
    expect(v.revealed).toEqual([
      { seat: 0, cards: cards('As Ad') },
      { seat: 1, cards: cards('Ks Kd') },
    ]);
    expect(v.me).toMatchObject({ canVote: true, vote: null });
    expect(v.seats.map((s) => s.ritVote)).toEqual([null, null]);

    let after = await table.vote(0, true);
    expect(after.phase).toBe('decide');
    expect(after.seats.map((s) => s.ritVote)).toEqual([true, null]);
    after = await table.vote(1, true);

    expect(after.phase).toBe('showdown');
    expect(after.lastResult?.twice).toBe(true);
    expect(after.lastResult?.board).toEqual(cards('2c 7d 9h Jc 3s'));
    expect(after.lastResult?.board2).toEqual(cards('Kh 4c 8d Tc 5h'));
    expect(after.lastResult?.pots).toEqual([
      { amount: 1000, seats: [0], names: ['P0'], hand: 'Pair of aces', run: 1 },
      { amount: 1000, seats: [1], names: ['P1'], hand: 'Three of a kind, kings', run: 2 },
    ]);
    expect(after.lastResult?.shown.find((h) => h.seat === 1)).toMatchObject({
      hand: 'Pair of kings',
      hand2: 'Three of a kind, kings',
    });
    expect(await table.stacks()).toEqual({ 0: 1000, 1: 1000 });
    await balanced(table);
  });

  it('never deals a card twice across the two boards', async () => {
    const { table } = await allIn({}, '');
    const v = (await table.vote(0, true)) && (await table.vote(1, true));
    const all = [...v.lastResult!.board, ...v.lastResult!.board2, ...v.lastResult!.shown.flatMap((h) => h.cards)];
    expect(all).toHaveLength(14);
    expect(new Set(all).size).toBe(14);
  });

  it('keeps the cards already out when the all-in comes later', async () => {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1], { 0: 'As Ad', 1: 'Ks Kd' }, '2c 7d 9h Jc 3s Kh 4c');
    await table.dealNow();
    await table.act(0, 'call', 5);
    await table.act(1, 'check');
    // On the flop (2c 7d 9h) someone shoves and is called.
    await table.actNext('raise', 990);
    let v = await table.actNext('call', 990);
    expect(v.phase).toBe('decide');
    expect(v.board).toEqual(cards('2c 7d 9h'));
    await table.vote(0, true);
    v = await table.vote(1, true);
    expect(v.lastResult?.board).toEqual(cards('2c 7d 9h Jc 3s'));
    expect(v.lastResult?.board2).toEqual(cards('2c 7d 9h Kh 4c'));
    expect(v.lastResult?.runoutFrom).toBe(3);
    await balanced(table);
  });

  it('runs it once if anyone says no', async () => {
    const { table } = await allIn({ 0: 'As Ad', 1: 'Ks Kd' }, '2c 7d 9h Jc 3s');
    await table.vote(0, true);
    const v = await table.vote(1, false);
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.twice).toBe(false);
    expect(v.lastResult?.board2).toEqual([]);
    expect(v.lastResult?.pots).toEqual([{ amount: 2000, seats: [0], names: ['P0'], hand: 'Pair of aces', run: null }]);
    expect(v.log.some((e) => e.k === 'once')).toBe(true);
  });

  it('runs it once when time runs out', async () => {
    const { table } = await allIn({}, '');
    await table.vote(0, true);
    const v = await table.expireVote();
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.twice).toBe(false);
  });

  it('counts a player who is sitting out as a no', async () => {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1]);
    await table.dealNow();
    await table.act(0, 'raise', 1000);
    await table.sitOut(0, true);
    const v = await table.act(1, 'call', 990);
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.twice).toBe(false);
  });

  it('gives an odd chip to the first run', async () => {
    const table = await Table.open(db, { runTwice: true });
    // Seat 0 wins the first board, seat 2 the second; seat 1 folds its 5.
    await seat(table, [0, 1, 2], { 0: 'As Ad', 1: '2c 3d', 2: 'Ks Kd' }, '4c 7d 9h Jc 6s Kh 5c 8d Tc 2h');
    await table.dealNow();
    await table.act(0, 'raise', 1000);
    await table.act(1, 'fold');
    let v = await table.act(2, 'call', 990);
    expect(v.phase).toBe('decide');
    await table.vote(0, true);
    v = await table.vote(2, true);
    expect(v.lastResult?.pots.map((p) => [p.amount, p.seats, p.run])).toEqual([
      [1003, [0], 1],
      [1002, [2], 2],
    ]);
    expect(await table.stacks()).toEqual({ 0: 1003, 1: 995, 2: 1002 });
    await balanced(table);
  });

  it('splits side pots as well', async () => {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1, 2], { 0: 'Qs Qd', 1: 'As Ad', 2: 'Ks Kd' }, '2c 7d 9h Jc 3s 4c 8d Th Kh 5s');
    await table.setStack(1, 100);
    await table.setStack(2, 300);
    await table.dealNow();
    await table.act(0, 'raise', 1000);
    await table.act(1, 'call', 95);
    let v = await table.act(2, 'call', 290);
    expect(v.phase).toBe('decide');
    for (const s of [0, 1, 2]) v = await table.vote(s, true);
    // Main pot 300, side pot 400: each split down the middle. Aces take the
    // first board; the second gives the kings a set.
    expect(v.lastResult?.pots.map((p) => [p.amount, p.seats, p.run])).toEqual([
      [150, [1], 1],
      [150, [2], 2],
      [200, [2], 1],
      [200, [2], 2],
    ]);
    expect(await table.stacks()).toEqual({ 0: 700, 1: 150, 2: 550 });
    await balanced(table);
  });

  it('lets someone who covered the all-in leave while the others decide', async () => {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1, 2]);
    await table.setStack(0, 300);
    await table.setStack(1, 300);
    await table.dealNow();
    await table.act(0, 'raise', 300);
    await table.act(1, 'call', 295);
    let v = await table.act(2, 'call', 290);
    expect(v.phase).toBe('decide');
    // Seat 2 has chips behind, so leaving folds them; their 300 stays in.
    await table.leave(2);
    v = await table.view();
    expect(v.phase).toBe('decide');
    await table.vote(0, true);
    v = await table.vote(1, true);
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots.reduce((sum, p) => sum + p.amount, 0)).toBe(900);
    await balanced(table);
  });

  it('awards the pot when the only other player still in leaves', async () => {
    const table = await Table.open(db, { runTwice: true });
    await seat(table, [0, 1]);
    await table.setStack(0, 300);
    await table.dealNow();
    await table.act(0, 'raise', 300);
    expect((await table.act(1, 'call', 290)).phase).toBe('decide');
    await table.leave(1);
    const v = await table.view();
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots[0]).toMatchObject({ seats: [0], amount: 600 });
    await balanced(table);
  });

  it('calls off a hand stuck deciding when the table is wound up', async () => {
    const { table } = await allIn({}, '');
    await db.query(`update poker_tables set updated_at = now() - interval '13 hours' where id = $1`, [table.id]);
    await call(db, 'poker_list', { p_group: GROUP, p_secret: SECRET });
    const v = await table.view();
    expect(v.phase).toBe('closed');
    expect(v.entries.map((e) => e.cashedOut)).toEqual([1000, 1000]);
  });
});
