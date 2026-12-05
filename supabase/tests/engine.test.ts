import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GROUP, SECRET, Table, call, cards, freshDb, queueDeal, rigDeck, type TableState } from './harness';

/**
 * The rules of the game, hand by hand, with the cards arranged so every
 * outcome is known in advance. Blinds are 5/10 and buy-ins 1000 throughout
 * (cents, so $0.05/$0.10 and $10, the group's defaults).
 *
 * The first button goes to the lowest seat (the rigged random number is 0).
 * Every test plays at a table of its own, so they share one database.
 */

let db: PGlite;
beforeAll(async () => {
  db = await freshDb();
  await rigDeck(db);
});
beforeEach(async () => {
  // Nothing a test queued and didn't deal may leak into the next one, and
  // earlier tables mustn't count towards the group's limit of open tables.
  await db.exec(`
    delete from test_cards;
    update poker_tables set closed_at = now(), phase = 'closed' where closed_at is null;
  `);
});

async function balanced(table: Table) {
  const { boughtIn, accounted } = await table.conservation();
  expect(accounted, 'chips appeared or vanished').toBe(boughtIn);
}

/** Seat everyone, queue the deal and get the first hand going. */
async function startHand(
  table: Table,
  seats: number[],
  holes: Record<number, string>,
  board = '',
): Promise<TableState> {
  await queueDeal(db, holes, board);
  for (const s of seats) await table.sit(s);
  return table.dealNow();
}

describe('heads-up', () => {
  it('posts the small blind on the button, which acts first before the flop and last after', async () => {
    const table = await Table.open(db);
    const s = await startHand(table, [0, 1], { 0: 'As Ad', 1: 'Kc Kd' }, '2c 7d 9h Js 3s');

    expect(s.phase).toBe('preflop');
    expect(s.button).toBe(0);
    expect(s.seats.map((x) => x.bet)).toEqual([5, 10]);
    expect(s.toAct).toBe(0);

    await table.act(0, 'call', 5);
    let v = await table.view(1);
    expect(v.toAct).toBe(1);
    // The big blind's option: check or raise, nothing to call.
    expect(v.me).toMatchObject({ isTurn: true, canCheck: true, canCall: false, canRaise: true, minRaiseTo: 20 });

    await table.act(1, 'check');
    v = await table.view();
    expect(v.phase).toBe('flop');
    expect(v.board).toHaveLength(3);
    // After the flop the big blind (not the button) is first.
    expect(v.toAct).toBe(1);

    for (const street of ['turn', 'river']) {
      await table.act(1, 'check');
      await table.act(0, 'check');
      expect((await table.view()).phase).toBe(street);
    }
    await table.act(1, 'check');
    v = await table.act(0, 'check');

    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots).toEqual([{ amount: 20, seats: [0], names: ['P0'], hand: 'Pair of aces', run: null }]);
    expect(v.lastResult?.shown.map((h) => h.seat).sort()).toEqual([0, 1]);
    expect(await table.stacks()).toEqual({ 0: 1010, 1: 990 });
    await balanced(table);
  });

  it('gives the big blind the pot, less its own uncalled half, when the button folds', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    const v = await table.act(0, 'fold');
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots[0]).toMatchObject({ amount: 10, seats: [1] });
    expect(v.lastResult?.shown).toEqual([]);
    expect(await table.stacks()).toEqual({ 0: 995, 1: 1005 });
    expect(v.log.some((e) => e.k === 'return' && e.amount === 5)).toBe(true);
    await balanced(table);
  });

  it('moves the button every hand', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await table.act(0, 'fold');
    const next = await table.dealNow();
    expect(next.handNo).toBe(2);
    expect(next.button).toBe(1);
    expect(next.toAct).toBe(1);
    expect(next.seats.find((s) => s.seat === 1)?.bet).toBe(5);
  });

  it('only asks the small blind to match a big blind who is all-in for less', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.setStack(1, 6);
    await queueDeal(db, { 0: 'Kc Kd', 1: 'As Ad' }, '2c 7d 9h Js 3s');
    const s = await table.dealNow();
    expect(s.seats.find((x) => x.seat === 1)).toMatchObject({ bet: 6, allIn: true });

    const me = (await table.view(0)).me!;
    expect(me.toCall).toBe(1);
    expect(me.canRaise).toBe(false);

    const v = await table.act(0, 'call', 1);
    // Nobody left to bet: the board runs out and the hands are shown.
    expect(v.phase).toBe('showdown');
    expect(v.board).toHaveLength(5);
    expect(v.lastResult?.runoutFrom).toBe(0);
    expect(v.lastResult?.pots).toEqual([{ amount: 12, seats: [1], names: ['P1'], hand: 'Pair of aces', run: null }]);
    expect(await table.stacks()).toEqual({ 0: 994, 1: 12 });
    await balanced(table);
  });
});

describe('three or more players', () => {
  it('starts the betting left of the big blind and gives the big blind its option', async () => {
    const table = await Table.open(db);
    const s = await startHand(table, [0, 1, 2], {});
    expect(s.button).toBe(0);
    expect(s.seats.map((x) => x.bet)).toEqual([0, 5, 10]);
    expect(s.toAct).toBe(0);

    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    const bb = await table.view(2);
    expect(bb.toAct).toBe(2);
    expect(bb.me).toMatchObject({ canCheck: true, canRaise: true });
    await table.act(2, 'check');

    const flop = await table.view();
    expect(flop.phase).toBe('flop');
    expect(flop.pot).toBe(30);
    // Postflop, first live seat after the button.
    expect(flop.toAct).toBe(1);
  });

  it('enforces the minimum raise and resets it on a full raise', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await expect(table.act(0, 'raise', 15)).rejects.toThrow(/isn't allowed/);
    await table.act(0, 'raise', 30); // raises by 20
    const sb = await table.view(1);
    expect(sb.me).toMatchObject({ toCall: 25, minRaiseTo: 50, maxRaiseTo: 1000 });
    await expect(table.act(1, 'raise', 49)).rejects.toThrow(/isn't allowed/);
    await table.act(1, 'raise', 50);
    expect((await table.view(2)).me).toMatchObject({ toCall: 40, minRaiseTo: 70 });
  });

  it('does not reopen the betting for an all-in short of a full raise', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.sit(2);
    await table.setStack(2, 140);
    await table.dealNow();
    // Everyone limps; the big blind checks.
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    // Flop: seat 1 bets 100, seat 2 is all-in for 130 total (+30, short of
    // the 100 needed to raise), seat 0 hasn't acted and may still raise.
    await table.act(1, 'raise', 100);
    await table.act(2, 'raise', 130);
    const zero = await table.view(0);
    expect(zero.me).toMatchObject({ toCall: 130, canRaise: true, minRaiseTo: 230 });
    await table.act(0, 'call', 130);
    // Back to the original bettor, who has already acted: call or fold only.
    const one = await table.view(1);
    expect(one.me).toMatchObject({ isTurn: true, toCall: 30, canRaise: false });
    await expect(table.act(1, 'raise', 300)).rejects.toThrow(/can't raise/);
    await table.act(1, 'call', 30);
    expect((await table.view()).phase).toBe('turn');
    await balanced(table);
  });

  it('reopens the betting when short all-ins add up to a full raise', async () => {
    const table = await Table.open(db, { seats: 6 });
    for (const s of [0, 1, 2, 3]) await table.sit(s);
    await table.setStack(2, 160); // 10 in for the big blind preflop + 150
    await table.setStack(3, 220); // 10 + 210
    await table.dealNow();
    // Button 0, SB 1, BB 2, seat 3 first to act.
    await table.act(3, 'call', 10);
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    await table.act(2, 'check');
    // Flop: seat 1 bets 100; seat 2 all-in to 150 (+50); seat 3 all-in to 210 (+60).
    await table.act(1, 'raise', 100);
    await table.act(2, 'raise', 150);
    await table.act(3, 'raise', 210);
    await table.act(0, 'call', 210);
    // Seat 1 bet 100 and now faces 210: 110 more, at least a full raise of 100.
    const one = await table.view(1);
    expect(one.me).toMatchObject({ toCall: 110, canRaise: true, minRaiseTo: 310 });
  });

  it('builds side pots and returns the uncalled part of the biggest bet', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.sit(2);
    await table.setStack(1, 100);
    await table.setStack(2, 300);
    // Short stack best, middle stack second, big stack worst.
    await queueDeal(db, { 0: 'Qs Qd', 1: 'As Ad', 2: 'Ks Kd' }, '2c 7d 9h Jc 3s');
    await table.dealNow();
    // The big stack shoves; the others call all-in for less.
    await table.act(0, 'raise', 1000);
    await table.act(1, 'call', 95);
    const v = await table.act(2, 'call', 290);

    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.runoutFrom).toBe(0);
    expect(v.lastResult?.pots).toEqual([
      { amount: 300, seats: [1], names: ['P1'], hand: 'Pair of aces', run: null },
      { amount: 400, seats: [2], names: ['P2'], hand: 'Pair of kings', run: null },
    ]);
    // Only 300 of the 1000 could be called.
    expect(v.log.some((e) => e.k === 'return' && e.seat === 0 && e.amount === 700)).toBe(true);
    expect(await table.stacks()).toEqual({ 0: 700, 1: 300, 2: 400 });
    await balanced(table);
  });

  it('does not let anyone raise when nobody left could call it', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.sit(2);
    await table.setStack(0, 100);
    await table.setStack(1, 300);
    await table.dealNow();
    await table.act(0, 'raise', 100);
    await table.act(1, 'raise', 300);
    // Both opponents are all-in: the big blind can only call or fold.
    const bb = await table.view(2);
    expect(bb.me).toMatchObject({ toCall: 290, canRaise: false });
    await expect(table.act(2, 'raise', 1000)).rejects.toThrow(/can't raise/);
  });

  it('splits a tied pot and gives the odd chip to the first winner after the button', async () => {
    const table = await Table.open(db);
    // A royal flush on the board: everyone still in ties.
    await startHand(table, [0, 1, 2], { 0: '2c 3d', 1: '4c 5d', 2: '6c 7d' }, 'As Ks Qs Js Ts');
    await table.act(0, 'call', 10);
    await table.act(1, 'fold'); // leaves 5 in a pot of 25
    await table.act(2, 'check');
    for (let i = 0; i < 3; i++) {
      await table.actNext('check');
      await table.actNext('check');
    }
    const v = await table.view();
    expect(v.lastResult?.pots).toEqual([{ amount: 25, seats: [2, 0], names: ['P2', 'P0'], hand: 'Royal flush', run: null }]);
    // The log keeps the hand's name alongside which hand it was.
    const win = v.log.find((e) => e.k === 'win');
    expect(win).toMatchObject({ hand: 'Royal flush', handNo: v.handNo, amount: 25 });
    expect(await table.stacks()).toEqual({ 0: 1002, 1: 995, 2: 1003 });
    await balanced(table);
  });

  it('returns an uncalled bet to the player who made it', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await table.act(0, 'raise', 500);
    await table.act(1, 'fold');
    const v = await table.act(2, 'fold');
    expect(v.lastResult?.pots[0]).toMatchObject({ amount: 25, seats: [0] });
    expect(v.log.some((e) => e.k === 'return' && e.amount === 490)).toBe(true);
    expect(await table.stacks()).toEqual({ 0: 1015, 1: 995, 2: 990 });
    await balanced(table);
  });
});

describe('the clock and the people', () => {
  it('checks for a player who runs out of time when they can, and sits them out', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await table.act(0, 'call', 10);
    await table.act(1, 'call', 5);
    // The big blind could check, so the clock checks for them.
    let v = await table.expireTurn();
    expect(v.log.some((e) => e.k === 'timeout' && e.seat === 2)).toBe(true);
    expect(v.seats.find((s) => s.seat === 2)).toMatchObject({ sittingOut: true, folded: false });
    expect(v.phase).toBe('flop');

    // On the flop, sitting out, they are checked through at once...
    await table.act(1, 'raise', 20);
    v = await table.view();
    // ...and folded to a bet without waiting for the clock.
    expect(v.seats.find((s) => s.seat === 2)?.folded).toBe(true);
    expect(v.toAct).toBe(0);
  });

  it('folds a player who runs out of time facing a bet', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    const v = await table.expireTurn();
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots[0].seats).toEqual([1]);
  });

  it('deals a player who sat out back in once they return', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await table.sitOut(2, true);
    await table.act(0, 'fold');
    await table.act(1, 'fold');
    // Next hand: seat 2 is sitting out, so only two are dealt in.
    let v = await table.dealNow();
    expect(v.seats.filter((s) => s.inHand).map((s) => s.seat)).toEqual([0, 1]);
    await table.sitOut(2, false);
    await table.actNext('fold');
    v = await table.dealNow();
    expect(v.seats.filter((s) => s.inHand).map((s) => s.seat)).toEqual([0, 1, 2]);
  });

  it('lets someone leave mid-hand, out of turn, without losing a chip', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await table.act(0, 'call', 10);
    // Seat 2 (big blind) leaves while seat 1 is to act: folded, paid out.
    await table.leave(2);
    let v = await table.view();
    expect(v.toAct).toBe(1);
    expect(v.seats.find((s) => s.seat === 2)).toMatchObject({ folded: true, leaving: true, stack: 0 });
    expect(v.entries.find((e) => e.playerId === 'p2')).toMatchObject({ boughtIn: 1000, cashedOut: 990 });
    await balanced(table);

    await table.act(1, 'call', 5);
    v = await table.view();
    expect(v.phase).toBe('flop');
    expect(v.pot).toBe(30);
    await table.actNext('raise', 50);
    v = await table.actNext('fold');
    expect(v.phase).toBe('showdown');
    await balanced(table);

    // Their seat is freed when the next hand is dealt.
    v = await table.dealNow();
    expect(v.seats.map((s) => s.seat)).toEqual([0, 1]);
    await balanced(table);
  });

  it('keeps an all-in hand live: its player can leave once it is over', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.sit(2);
    await table.setStack(1, 200);
    await queueDeal(db, { 0: '2c 7d', 1: 'As Ad', 2: '3c 8d' }, 'Ah 4s 9c Jd Kh');
    await table.dealNow();
    await table.act(0, 'call', 10);
    await table.act(1, 'raise', 200); // all-in
    await expect(table.leave(1)).rejects.toThrow(/all-in/);
    await table.act(2, 'call', 190);
    await table.act(0, 'call', 190);
    // Seat 1 wins the main pot without lifting a finger.
    for (let i = 0; i < 3; i++) {
      await table.actNext('check');
      await table.actNext('check');
    }
    const v = await table.view();
    expect(v.lastResult?.pots[0]).toMatchObject({ amount: 600, seats: [1] });
    await table.leave(1);
    expect((await table.view()).entries.find((e) => e.playerId === 'p1')).toMatchObject({ cashedOut: 600 });
    await balanced(table);
  });

  it('moves on when a player leaving out of turn leaves nothing to answer', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await table.sit(2);
    await table.setStack(1, 30);
    await queueDeal(db, { 0: '7c 2d', 1: 'As Ad', 2: 'Ks Kd' }, '3c 8d 9h Jc 4s');
    await table.dealNow();
    await table.act(0, 'call', 10);
    await table.act(1, 'raise', 30); // all-in
    await table.act(2, 'raise', 60);
    await table.act(0, 'raise', 120);
    // Seat 2 faces 120 -- until seat 0 walks away. Then the only bet left
    // to match is seat 1's all-in, which seat 2 has already covered.
    await table.leave(0);
    const v = await table.view();
    expect(v.phase).toBe('showdown');
    expect(v.toAct).toBeNull();
    // Main pot, 30 from each, to the aces. The rest -- seat 2's extra 30 and
    // the 90 seat 0 left above that -- only seat 2 could win.
    expect(v.lastResult?.pots).toEqual([
      { amount: 90, seats: [1], names: ['P1'], hand: 'Pair of aces', run: null },
      { amount: 120, seats: [2], names: ['P2'], hand: 'Pair of kings', run: null },
    ]);
    // The hand ended with their leaving, so their seat is already free.
    expect(await table.stacks()).toEqual({ 1: 90, 2: 1060 });
    expect(v.entries.find((e) => e.playerId === 'p0')?.cashedOut).toBe(880);
    await balanced(table);
  });

  it('ends the hand when the last opponent leaves', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await table.leave(1);
    const v = await table.view();
    expect(v.phase).toBe('showdown');
    expect(v.lastResult?.pots[0]).toMatchObject({ seats: [0], amount: 15 });
    expect(v.seats.map((s) => s.seat)).toEqual([0]);
    await balanced(table);
  });

  it('closes the table when the last player leaves', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    const v = await table.leave(0);
    expect(v.phase).toBe('closed');
    expect(v.entries).toEqual([{ playerId: 'p0', name: 'P0', boughtIn: 1000, cashedOut: 1000, stack: 0 }]);
  });

  it('adds a buy-in only between hands, or once folded', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await expect(table.rebuy(0)).rejects.toThrow(/once you're out of this hand/);
    await table.act(0, 'fold');
    await table.rebuy(0);
    expect(await table.stacks()).toEqual({ 0: 1995, 1: 1005 });
    const v = await table.view(0);
    expect(v.entries.find((e) => e.playerId === 'p0')?.boughtIn).toBe(2000);
    await balanced(table);
  });

  it('a busted player sits out until they buy back in', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    await table.sit(1);
    await queueDeal(db, { 0: 'As Ad', 1: 'Kc Kd' }, '2c 7d 9h Js 3s');
    await table.dealNow();
    await table.act(0, 'raise', 1000);
    let v = await table.act(1, 'call', 990);
    expect(await table.stacks()).toEqual({ 0: 2000, 1: 0 });

    v = await table.dealNow();
    expect(v.phase).toBe('waiting');
    await table.rebuy(1);
    v = await table.dealNow();
    expect(v.phase).toBe('preflop');
    await balanced(table);
  });

  it('ends the game after the hand in play, paying everyone out', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    let v = await table.end(true);
    expect(v.endRequested).toBe(true);
    expect(v.phase).toBe('preflop');
    await table.act(0, 'fold');
    await table.act(1, 'fold');
    v = await table.dealNow();
    expect(v.phase).toBe('closed');
    expect(v.seats).toEqual([]);
    const net = v.entries.reduce((sum, e) => sum + e.cashedOut - e.boughtIn, 0);
    expect(net).toBe(0);
    expect(v.entries.find((e) => e.playerId === 'p2')?.cashedOut).toBe(1005);
    await expect(table.sit(3)).rejects.toThrow(/game has ended/);
  });

  it('can be told not to end after all', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await table.end(true);
    await table.end(false);
    await table.act(0, 'fold');
    const v = await table.dealNow();
    expect(v.phase).toBe('preflop');
  });

  it('winds up a table nobody has touched for half a day', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await table.act(0, 'call', 5);
    await db.query(`update poker_tables set updated_at = now() - interval '13 hours' where id = $1`, [table.id]);
    const list = await call<{ tables: { id: string; closedAt: number | null; entries: { cashedOut: number }[] }[] }>(
      db, 'poker_list', { p_group: GROUP, p_secret: SECRET },
    );
    const found = list.tables.find((t) => t.id === table.id)!;
    expect(found.closedAt).not.toBeNull();
    // The hand in play was called off: both get their 10 back.
    expect(found.entries.map((e) => e.cashedOut)).toEqual([1000, 1000]);
  });
});

describe('who can see and do what', () => {
  it('shows each player their own cards and nobody else\'s', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], { 0: 'As Ad', 1: 'Kc Kd', 2: 'Qh Qs' });
    const zero = await table.view(0);
    const one = await table.view(1);
    const watcher = await table.view();
    expect(zero.me?.cards).toEqual(cards('As Ad'));
    expect(one.me?.cards).toEqual(cards('Kc Kd'));
    expect(watcher.me).toBeNull();
    for (const v of [zero, one, watcher]) {
      for (const s of v.seats) expect(s).not.toHaveProperty('cards');
      expect(v.lastResult).toBeNull();
      const text = JSON.stringify(v.log);
      expect(text).not.toMatch(/"cards"/);
    }
  });

  it('describes your hand once the flop is out', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], { 0: 'As Ad', 1: 'Kc Kd' }, 'Ah 7d 2c 9s 3h');
    expect((await table.view(0)).me?.best).toBeNull();
    await table.act(0, 'call', 5);
    await table.act(1, 'check');
    expect((await table.view(0)).me?.best).toBe('Three of a kind, aces');
    expect((await table.view(1)).me?.best).toBe('Pair of kings');
  });

  it('refuses the wrong password, a stranger\'s token, and acting out of turn', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await expect(
      call(db, 'poker_view', { p_group: GROUP, p_secret: 'wrong-password', p_table: table.id, p_token: null, p_known: null }),
    ).rejects.toThrow(/invalid group name or password/);
    await expect(
      call(db, 'poker_act', {
        p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: 'made-up', p_hand: 1, p_action: 'fold', p_amount: null,
      }),
    ).rejects.toThrow(/not sitting at this table/);
    await expect(table.act(1, 'check')).rejects.toThrow(/not your turn/);
  });

  it('keeps tables to their own group', async () => {
    const table = await Table.open(db);
    await call(db, 'ledger_create', { p_id: 'other-group', p_secret: 'password2', p_data: {} });
    await expect(
      call(db, 'poker_view', { p_group: 'other-group', p_secret: 'password2', p_table: table.id, p_token: null, p_known: null }),
    ).rejects.toThrow(/doesn't exist/);
    const list = await call<{ tables: unknown[] }>(db, 'poker_list', { p_group: 'other-group', p_secret: 'password2' });
    expect(list.tables).toEqual([]);
  });

  it('refuses a call for an amount the player was not shown', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1, 2], {});
    await expect(table.act(0, 'call', 5)).rejects.toThrow(/bet changed/);
    await table.act(0, 'call', 10);
  });

  it('refuses a tap that arrives after the hand has moved on', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    await table.act(0, 'fold');
    await table.dealNow();
    await expect(
      call(db, 'poker_act', {
        p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: table.token(1),
        p_hand: 1, p_action: 'fold', p_amount: null,
      }),
    ).rejects.toThrow(/not your turn/);
  });

  it('lets you take your seat back on a new phone, but not from under an active one', async () => {
    const table = await Table.open(db);
    await table.sit(0, 'Ana', 'ana');
    await table.sit(1, 'Ben', 'ben');
    const oldToken = table.token(0);
    await expect(table.sit(4, 'Ana', 'ana')).rejects.toThrow(/already sitting at this table/);

    await db.query(`update poker_seats set last_seen = now() - interval '1 minute' where token = $1`, [oldToken]);
    const fresh = await table.sit(4, 'Ana', 'ana');
    expect(fresh).not.toBe(oldToken);
    const v = await table.view(4);
    // Same seat, same chips; the old phone's token no longer works.
    expect(v.me?.seat).toBe(0);
    await expect(
      call(db, 'poker_rebuy', { p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: oldToken }),
    ).rejects.toThrow(/not sitting at this table/);
  });

  it('answers "anything new?" with a few bytes when nothing has changed', async () => {
    const table = await Table.open(db);
    await table.sit(0);
    const v = await table.view(0);
    const again = await call<TableState>(db, 'poker_view', {
      p_group: GROUP, p_secret: SECRET, p_table: table.id, p_token: table.token(0), p_known: v.version,
    });
    // Plus whether the host is still about, which changes with time alone.
    expect(again).toEqual({ same: true, version: v.version, hostAway: false });
  });

  it('keeps the engine itself out of reach of the public API role', async () => {
    const { rows } = await db.query<{ ok: boolean }>(
      `select has_schema_privilege('anon', 'poker', 'usage') as ok`,
    );
    expect(rows[0].ok).toBe(false);
    const { rows: fns } = await db.query<{ name: string; ok: boolean }>(
      `select p.proname as name, has_function_privilege('anon', p.oid, 'execute') as ok
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'poker\\_%'`,
    );
    // Exactly the calls the app makes, and nothing else.
    expect(fns.map((f) => f.name).sort()).toEqual([
      'poker_act', 'poker_call_clock', 'poker_claim_host', 'poker_create', 'poker_deal', 'poker_delete', 'poker_end',
      'poker_extend', 'poker_leave', 'poker_list', 'poker_pause', 'poker_pre_action', 'poker_rabbit', 'poker_rebuy',
      'poker_settings', 'poker_show', 'poker_sit', 'poker_sit_out', 'poker_view', 'poker_vote',
    ]);
    expect(fns.every((f) => f.ok)).toBe(true);
  });

  it('is safe to run the schema again on a live database', async () => {
    const table = await Table.open(db);
    await startHand(table, [0, 1], {});
    const { SCHEMA } = await import('./harness');
    await db.exec(SCHEMA);
    await rigDeck(db);
    const v = await table.view();
    expect(v.phase).toBe('preflop');
    await table.act(0, 'fold');
    await balanced(table);
  });
});
