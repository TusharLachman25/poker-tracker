import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { Table, freshDb, type Settings, type TableState } from './harness';

/**
 * Hundreds of hands of random but legal play, with real random cards: people
 * raising odd amounts, going all-in, running it twice (or not), timing out,
 * sitting out, leaving mid-hand, sitting back down and rebuying -- at tables
 * with random house rules, whose host changes the blinds and the rules,
 * pauses and deals as the game goes on. After every single step the books
 * must balance to the cent, no card may be dealt twice, and the betting must
 * be waiting on someone it should be waiting on; every finished pot is
 * checked against an independent reckoning.
 *
 * FUZZ_HANDS=2000 npx vitest run supabase/tests/fuzz.test.ts   for a long run.
 * FUZZ_SEED=123 replays a particular run (as far as the shuffle allows).
 */

const HANDS = Number(process.env.FUZZ_HANDS ?? 200);
const SEED = Number(process.env.FUZZ_SEED ?? Date.now() % 1_000_000);

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The reference evaluator from score.test.ts, to check who won each pot.
function eval5(hand: number[]): number[] {
  const ranks = hand.map((c) => Math.floor(c / 4) + 2).sort((a, b) => b - a);
  const flush = hand.every((c) => c % 4 === hand[0] % 4);
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const unique = [...new Set(ranks)];
  let straight = 0;
  if (unique.length === 5) {
    if (unique[0] - unique[4] === 4) straight = unique[0];
    else if (unique.join() === '14,5,4,3,2') straight = 5;
  }
  if (straight && flush) return [8, straight];
  if (groups[0][1] === 4) return [7, groups[0][0], groups[1][0]];
  if (groups[0][1] === 3 && groups[1][1] === 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5, ...ranks];
  if (straight) return [4, straight];
  if (groups[0][1] === 3) return [3, ...groups.map((g) => g[0])];
  if (groups[0][1] === 2 && groups[1][1] === 2) return [2, ...groups.map((g) => g[0])];
  if (groups[0][1] === 2) return [1, ...groups.map((g) => g[0])];
  return [0, ...ranks];
}
const compare = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
};
function best(seven: number[]): number[] {
  let top: number[] = [];
  for (let a = 0; a < seven.length; a++)
    for (let b = a + 1; b < seven.length; b++) {
      const v = eval5(seven.filter((_, i) => i !== a && i !== b));
      if (compare(v, top) > 0) top = v;
    }
  return top;
}

interface SeatRow {
  seat: number;
  stack: number;
  street_bet: number;
  hand_bet: number;
  in_hand: boolean;
  folded: boolean;
  all_in: boolean;
  hole: number[] | null;
  leaving: boolean;
  sitting_out: boolean;
}

let db: PGlite;
beforeAll(async () => {
  db = await freshDb();
});

/** On a failure, print the table's recent history so it can be followed. */
async function checkInvariants(table: Table, where: string) {
  try {
    await invariants(table, where);
  } catch (e) {
    const { rows } = await db.query<{ hand_no: number; data: unknown }>(
      'select hand_no, data from poker_events where table_id = $1 order by id desc limit 40',
      [table.id],
    );
    const seats = (await db.query('select * from poker_seats where table_id = $1 order by seat', [table.id])).rows;
    const t = (await db.query('select * from poker_tables where id = $1', [table.id])).rows[0];
    console.log(`${where}\ntable: ${JSON.stringify(t)}\nseats: ${JSON.stringify(seats, null, 1)}\nlast events (newest first):\n${rows
      .map((r) => `  #${r.hand_no} ${JSON.stringify(r.data)}`)
      .join('\n')}`);
    throw e;
  }
}

async function invariants(table: Table, where: string) {
  const { boughtIn, accounted } = await table.conservation();
  expect(accounted, `${where}: chips appeared or vanished`).toBe(boughtIn);

  const t = (await db.query<{
    phase: string; board: number[]; board2: number[]; to_act: number | null;
    current_bet: number; big_blind: number; small_blind: number; deadline: string | null;
    last_result: { runoutFrom: number | null; uncontested?: unknown; rabbit?: number[] } | null;
    turn_seconds: number; clock_called: boolean; turn_started: string | null;
    sb_seat: number | null; bb_seat: number | null; rabbit_cards: number[];
  }>(
    `select phase, board, board2, to_act, current_bet, big_blind, small_blind, deadline, last_result,
            turn_seconds, clock_called, turn_started, sb_seat, bb_seat, rabbit_cards
       from poker_tables where id = $1`,
    [table.id],
  )).rows[0];
  const seats = (await db.query<SeatRow>(
    'select * from poker_seats where table_id = $1 order by seat', [table.id],
  )).rows;

  const betting = ['preflop', 'flop', 'turn', 'river'].includes(t.phase);

  // Whoever is thinking has a clock exactly when the table has a limit or
  // the host has called the clock on them, and their turn has a start.
  if (betting && t.to_act !== null) {
    const clocked = t.clock_called || t.turn_seconds > 0;
    expect(t.deadline !== null, `${where}: a clock with turnSeconds ${t.turn_seconds}, called ${t.clock_called}`).toBe(clocked);
    expect(t.turn_started, `${where}: when the turn started`).not.toBeNull();
  }
  // The blinds were posted by players dealt into this hand, and a single
  // blind has no small blind.
  if (betting) {
    expect(t.bb_seat, `${where}: big blind seat`).not.toBeNull();
    expect(seats.some((s) => s.seat === t.bb_seat && s.in_hand), `${where}: big blind dealt in`).toBe(true);
    if (t.small_blind === 0) expect(t.sb_seat, `${where}: small blind at a single-blind table`).toBeNull();
    else expect(seats.some((s) => s.seat === t.sb_seat && s.in_hand), `${where}: small blind dealt in`).toBe(true);
  }
  for (const s of seats) {
    expect(s.stack, `${where}: seat ${s.seat} stack`).toBeGreaterThanOrEqual(0);
    expect(s.street_bet, `${where}: seat ${s.seat} street bet`).toBeLessThanOrEqual(s.hand_bet);
    // After the hand the flag stays up for the result screen, over the
    // winnings; while it's being played, all-in means no chips behind.
    if (betting && s.all_in) expect(s.stack, `${where}: all-in with chips`).toBe(0);
  }

  // Run twice, both boards start with whatever was out when the betting
  // stopped -- the same cards, once. Everything after that is new.
  let shared = 0;
  if (t.board2.length > 0) {
    shared = t.last_result?.runoutFrom ?? -1;
    expect([0, 3, 4], `${where}: where the second run started`).toContain(shared);
    expect(t.board2.slice(0, shared), `${where}: the boards don't share their start`).toEqual(t.board.slice(0, shared));
  }
  // What would have come is drawn only after a hand everyone folded, and
  // fills the board out to five.
  if (t.rabbit_cards.length > 0) {
    expect(t.phase, `${where}: the rest of the board mid-hand`).toBe('showdown');
    expect(t.last_result?.uncontested, `${where}: the rest of the board after a showdown`).toBeTruthy();
    expect(t.board.length + t.rabbit_cards.length, `${where}: the rest of the board`).toBe(5);
    expect(t.last_result?.rabbit, `${where}: the rest of the board as shown`).toEqual(t.rabbit_cards);
  }
  // No card twice -- the rest of the board included, which never holds a
  // card anyone was dealt, folded or not.
  const dealt = [...t.board, ...t.board2.slice(shared), ...t.rabbit_cards, ...seats.flatMap((s) => s.hole ?? [])];
  expect(new Set(dealt).size, `${where}: a card was dealt twice`).toBe(dealt.length);
  for (const c of dealt) expect(c >= 0 && c < 52, `${where}: card ${c}`).toBe(true);

  const live = seats.filter((s) => s.in_hand && !s.folded);
  const boardSize: Record<string, number> = { preflop: 0, flop: 3, turn: 4, river: 5 };
  if (t.phase in boardSize) {
    expect(t.board.length, `${where}: board on the ${t.phase}`).toBe(boardSize[t.phase]);
    expect(t.board2, `${where}: a second board mid-hand`).toEqual([]);
    expect(live.length, `${where}: a hand in play with one player`).toBeGreaterThanOrEqual(2);
    for (const s of live) expect(s.hole?.length, `${where}: seat ${s.seat} cards`).toBe(2);
    const maxBet = Math.max(0, ...seats.map((s) => s.street_bet));
    expect(t.current_bet, `${where}: current bet`).toBeGreaterThanOrEqual(maxBet);
    if (t.current_bet !== maxBet) {
      // Only a short big blind leaves the bet above what anyone has put in.
      expect(t.phase).toBe('preflop');
      expect(t.current_bet).toBe(t.big_blind);
    }
    expect(t.to_act, `${where}: nobody to act`).not.toBeNull();
    const { rows } = await db.query<{ ok: boolean }>('select poker.needs_action($1, $2) as ok', [table.id, t.to_act]);
    expect(rows[0].ok, `${where}: waiting on seat ${t.to_act}, who has nothing to do`).toBe(true);
  } else if (t.phase === 'decide') {
    // Everyone all-in (or one player covering them all), cards still to come.
    expect([0, 3, 4], `${where}: board while deciding`).toContain(t.board.length);
    expect(t.board2).toEqual([]);
    expect(t.to_act, `${where}: someone to act while deciding`).toBeNull();
    expect(t.deadline, `${where}: no clock on the decision`).not.toBeNull();
    expect(live.length).toBeGreaterThanOrEqual(2);
    expect(live.filter((s) => !s.all_in).length, `${where}: deciding with betting left`).toBeLessThanOrEqual(1);
    for (const s of seats) expect(s.street_bet, `${where}: bets left out while deciding`).toBe(0);
  } else {
    for (const s of seats) {
      expect(s.hand_bet, `${where}: chips left in a finished pot`).toBe(0);
    }
  }
}

/**
 * Check a finished hand's pots from first principles: rebuild what every seat
 * put in from the hand's own event log, lay the side pots out again, split
 * each in two when the hand was run twice, and award every part with the
 * reference evaluator on its own board.
 */
async function checkResult(table: Table, v: TableState, where: string) {
  const r = v.lastResult;
  if (!r) return;
  for (const p of r.pots) expect(p.amount, `${where}: empty pot`).toBeGreaterThan(0);
  if (r.shown.length === 0) {
    // Everyone else folded: one pot -- or none, when they folded to a single
    // blind, which simply went back.
    expect(r.pots.length, `${where}: uncontested with side pots`).toBeLessThanOrEqual(1);
    return;
  }
  expect(r.pots.length, `${where}: a showdown with no pots`).toBeGreaterThan(0);
  expect(r.board.length, `${where}: showdown before the river`).toBe(5);
  expect(r.board2.length, `${where}: second board`).toBe(r.twice ? 5 : 0);

  const { rows } = await db.query<{ data: { k: string; seat?: number; amount?: number } }>(
    'select data from poker_events where table_id = $1 and hand_no = $2 order by id',
    [table.id, r.handNo],
  );
  const total = new Map<number, number>();
  let street = new Map<number, number>();
  const put = (seat: number, x: number) => {
    total.set(seat, (total.get(seat) ?? 0) + x);
    street.set(seat, (street.get(seat) ?? 0) + x);
  };
  for (const { data: e } of rows) {
    if (e.k === 'sb' || e.k === 'bb' || e.k === 'call') put(e.seat!, e.amount!);
    else if (e.k === 'bet' || e.k === 'raise') put(e.seat!, e.amount! - (street.get(e.seat!) ?? 0));
    else if (e.k === 'return') put(e.seat!, -e.amount!);
    else if (e.k === 'board') street = new Map();
  }

  const boards = r.twice ? [r.board, r.board2] : [r.board];
  const values = boards.map((board) => new Map(r.shown.map((h) => [h.seat, best([...h.cards, ...board])])));
  const live = r.shown.map((h) => h.seat);
  const levels = [...new Set(live.map((s) => total.get(s) ?? 0))].filter((x) => x > 0).sort((a, b) => a - b);
  const expected: { amount: number; seats: number[]; run: number | null }[] = [];
  let prev = 0;
  levels.forEach((level, i) => {
    let amount = 0;
    for (const t of total.values()) {
      amount += i === levels.length - 1 ? t - Math.min(t, prev) : Math.min(t, level) - Math.min(t, prev);
    }
    const eligible = live.filter((s) => (total.get(s) ?? 0) >= level);
    if (amount > 0) {
      boards.forEach((_, run) => {
        const part = !r.twice ? amount : run === 0 ? amount - Math.floor(amount / 2) : Math.floor(amount / 2);
        if (part === 0) return;
        const value = values[run];
        const top = eligible.map((s) => value.get(s)!).reduce((a, b) => (compare(a, b) >= 0 ? a : b));
        expected.push({
          amount: part,
          seats: eligible.filter((s) => compare(value.get(s)!, top) === 0).sort(),
          run: r.twice ? run + 1 : null,
        });
      });
    }
    prev = level;
  });

  expect(
    r.pots.map((p) => ({ amount: p.amount, seats: [...p.seats].sort(), run: p.run })),
    `${where}: pots`,
  ).toEqual(expected);
}

describe('random play', () => {
  it(`keeps the books and the rules straight over ${HANDS} hands (seed ${SEED})`, async () => {
    const random = rng(SEED);
    const pick = <T,>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
    const chance = (p: number) => random() < p;

    let hands = 0;
    let games = 0;
    let actions = 0;
    let twice = 0;
    let rabbits = 0;
    let nextPlayer = 0;
    const RABBIT: NonNullable<Settings['rabbitHunt']>[] = ['never', 'always', 'ask'];

    /**
     * Random blinds -- a single blind a quarter of the time -- with a buy-in
     * that suits them (the server rightly refuses one below the big blind).
     */
    const blinds = (): Pick<Settings, 'smallBlind' | 'bigBlind' | 'buyIn'> => {
      const [small, big] = pick([[5, 10], [10, 20], [25, 50], [5, 5], [1, 2]]);
      return { smallBlind: chance(0.25) ? 0 : small, bigBlind: big, buyIn: big * pick([10, 40, 100]) };
    };

    while (hands < HANDS) {
      games++;
      const seats = 2 + Math.floor(random() * 8);
      const table = await Table.open(db, {
        ...blinds(),
        seats,
        anyRaise: chance(0.3),
        runTwice: chance(0.6),
        autoDeal: chance(0.75),
        dealDelay: pick([2, 5, 10]),
        turn: pick([0, 30, 30]),
        rabbitHunt: pick(RABBIT),
      });
      /** Hands whose ending has been looked at already. */
      const ended = new Set<number>();

      // Make the player to act run out of time. With no limit there's no
      // clock to run out until the host calls it.
      const timeOut = async () => {
        const now = await table.view();
        if (now.deadline === null && now.toAct !== null) {
          await table.thinkFor(61);
          await table.callClock();
        }
        return table.expireTurn();
      };

      const sitDown = async () => {
        const taken = new Set((await table.view()).seats.map((s) => s.seat));
        const max = (await table.view()).maxSeats;
        const free = Array.from({ length: max }, (_, i) => i).filter((i) => !taken.has(i));
        if (free.length === 0) return;
        const id = `p${nextPlayer++}`;
        await table.sit(pick(free), `Player ${id}`, id);
      };

      const players = 2 + Math.floor(random() * (seats - 1));
      for (let i = 0; i < players; i++) await sitDown();
      await checkInvariants(table, `game ${games} seated`);

      const handsHere = 5 + Math.floor(random() * 25);
      let dealtHere = 0;
      let lastHand = 0;
      let steps = 0;

      while (dealtHere < handsHere && hands < HANDS) {
        steps++;
        expect(steps, `game ${games} stuck`).toBeLessThan(5000);
        const v = await table.view();
        const where = `game ${games} hand ${v.handNo} (${v.phase})`;

        if (v.handNo !== lastHand) {
          lastHand = v.handNo;
          dealtHere++;
          hands++;
          // Nobody sees anybody else's cards -- unless everyone's all-in
          // already (the blinds can do that), when the hands still in are
          // turned over, and only those.
          const { rows: holes } = await db.query<{ seat: number; hole: number[] | null; live: boolean }>(
            'select seat, hole, in_hand and not folded as live from poker_seats where table_id = $1 order by seat',
            [table.id],
          );
          for (const [seat] of table.tokens) {
            const mine = await table.view(seat);
            for (const s of mine.seats) expect(s, where).not.toHaveProperty('cards');
            expect(mine.revealed, where).toEqual(
              mine.phase === 'decide' ? holes.filter((h) => h.live).map((h) => ({ seat: h.seat, cards: h.hole })) : [],
            );
            expect(mine.me?.cards ?? null, where).toEqual(holes.find((h) => h.seat === seat)?.hole ?? null);
          }
        }

        if (['preflop', 'flop', 'turn', 'river'].includes(v.phase)) {
          const actor = v.toAct!;
          const roll = random();
          if (roll < 0.03) {
            await timeOut();
          } else if (roll < 0.04 && table.tokens.has(actor)) {
            // The player thinking takes another minute, when they may.
            const mine = await table.view(actor);
            if (mine.me?.canExtend) {
              const after = await table.extend(actor);
              expect(after.deadline, `${where}: another minute`).toBe(mine.deadline! + 60_000);
            } else {
              await expect(table.extend(actor), `${where}: more time refused`).rejects.toThrow(/clock|no time limit|own turn/);
            }
          } else if (roll < 0.045) {
            // The host calls the clock on them, a minute or more in.
            await table.thinkFor(61);
            const after = await table.callClock();
            expect(after.clock, `${where}: clock called`).toBe(true);
            expect(after.deadline! - after.serverNow, `${where}: clock time`).toBeLessThanOrEqual(30_000);
            expect((await table.view(actor)).me?.canExtend ?? false, `${where}: more time after the clock`).toBe(false);
          } else if (roll < 0.05) {
            // The host switches the time limit off or on mid-turn.
            await table.settings({ turnSeconds: pick([0, 30]) });
          } else if (roll < 0.06 && table.tokens.size > 0) {
            const who = pick([...table.tokens.keys()]);
            const seat = v.seats.find((s) => s.seat === who);
            if (seat?.allIn && !seat.folded) {
              // An all-in hand can't be walked away from.
              await expect(table.leave(who)).rejects.toThrow(/all-in/);
            } else {
              await table.leave(who);
            }
          } else if (roll < 0.07 && table.tokens.size > 0) {
            await table.sitOut(pick([...table.tokens.keys()]), true);
          } else if (roll < 0.15) {
            // Someone waiting for their turn lines up what they'll do. The
            // server plays it when the turn comes -- if it still fits.
            const waiting = v.seats.filter(
              (s) => s.inHand && !s.folded && !s.allIn && s.seat !== actor && table.tokens.has(s.seat),
            );
            if (waiting.length > 0) {
              const who = pick(waiting).seat;
              const mine = (await table.view(who)).me!;
              const kind = pick(['checkfold', 'check', 'call', 'callany', null]);
              if (kind === 'call' && mine.toCall === 0) await table.preAction(who, 'check');
              else await table.preAction(who, kind, kind === 'call' ? mine.toCall : null);
            }
          } else if (roll < 0.165) {
            // The host changes the blinds or the raise rule mid-hand: they
            // wait for the next one.
            const before = { small: v.smallBlind, big: v.bigBlind, any: v.anyRaise };
            const next = await table.settings({ ...blinds(), anyRaise: chance(0.5) });
            expect([next.smallBlind, next.bigBlind, next.anyRaise], `${where}: rules changed mid-hand`).toEqual([
              before.small, before.big, before.any,
            ]);
          } else if (table.tokens.has(actor)) {
            const me = (await table.view(actor)).me!;
            expect(me.isTurn, where).toBe(true);
            const options: [string, number | null][] = [];
            if (me.canCheck) options.push(['check', null], ['check', null]);
            if (me.canCall) options.push(['call', me.toCall], ['call', me.toCall], ['fold', null]);
            if (me.canRaise) {
              const span = me.maxRaiseTo - me.minRaiseTo;
              options.push(
                ['raise', me.minRaiseTo],
                ['raise', me.minRaiseTo + Math.floor(random() * (span + 1))],
                ['raise', chance(0.4) ? me.maxRaiseTo : me.minRaiseTo],
              );
            }
            if (chance(0.05)) options.push(['fold', null]);
            const [action, amount] = pick(options);
            await table.act(actor, action, amount);
            actions++;
          } else {
            // The player to act has no phone here (they left): the clock acts.
            await timeOut();
          }
        } else if (v.phase === 'decide') {
          // Everyone's all-in: each player still in says whether to run it twice.
          if (chance(0.08)) {
            await table.expireVote();
          } else {
            const undecided = v.seats.filter((s) => s.inHand && !s.folded && s.ritVote === null && table.tokens.has(s.seat));
            if (undecided.length === 0) await table.expireVote();
            else await table.vote(pick(undecided).seat, chance(0.8));
          }
        } else {
          await checkResult(table, v, where);
          if (v.lastResult?.twice) twice++;
          // The first look at a hand everyone folded before the river: a
          // table that always shows the rest has done so, and at one that
          // shows it when asked, anyone sitting there may ask.
          const r = v.lastResult;
          if (r && v.phase === 'showdown' && !ended.has(r.handNo)) {
            ended.add(r.handNo);
            const folded = Boolean(r.uncontested) && r.board.length < 5;
            const mode = v.settings.rabbitHunt;
            if (folded && mode === 'always') {
              expect(r.rabbit?.length, `${where}: always shows the rest`).toBe(5 - r.board.length);
              rabbits++;
            } else {
              expect(r.rabbit, `${where}: the rest shown unasked`).toBeUndefined();
            }
            const askers = [...table.tokens.keys()];
            for (const s of askers) {
              expect((await table.view(s)).me?.canRabbit, `${where}: offered the rest`).toBe(folded && mode === 'ask');
            }
            if (folded && mode === 'ask' && askers.length > 0 && chance(0.6)) {
              const after = await table.rabbit(pick(askers));
              expect(after.lastResult?.rabbit?.length, `${where}: the rest when asked`).toBe(5 - r.board.length);
              expect(after.lastResult?.pots, `${where}: the pots after the rest`).toEqual(r.pots);
              rabbits++;
            }
          }
          // Now and then someone turns over cards nobody saw: exactly theirs.
          if (v.phase === 'showdown' && chance(0.3)) {
            const showers = [...table.tokens.keys()].filter((s) => v.seats.some((x) => x.seat === s && x.inHand));
            if (showers.length > 0) {
              const who = pick(showers);
              const before = await table.view(who);
              if (before.me?.canShow) {
                const after = await table.show(who);
                const { rows } = await db.query<{ hole: number[] }>(
                  'select hole from poker_seats where table_id = $1 and seat = $2', [table.id, who],
                );
                expect(after.lastResult?.flipped?.find((f) => f.seat === who)?.cards, `${where}: shown cards`).toEqual(rows[0].hole);
                expect(after.lastResult?.shown.some((h) => h.seat === who), `${where}: shown twice`).toBe(false);
              }
            }
          }
          // Between hands: bust-outs rebuy, people come back or sit down,
          // and the host fiddles with the table.
          for (const [seat] of [...table.tokens]) {
            const s = v.seats.find((x) => x.seat === seat);
            if (!s) continue;
            if (s.stack === 0 && chance(0.7)) await table.rebuy(seat);
            if (s.sittingOut && chance(0.5)) await table.sitOut(seat, false);
          }
          if (chance(0.1)) {
            const changed = await table.settings({
              ...blinds(),
              anyRaise: chance(0.3),
              runTwice: chance(0.6),
              autoDeal: chance(0.75),
              turnSeconds: pick([0, 15, 30, 60]),
              rabbitHunt: pick(RABBIT),
            });
            // Between hands everything applies at once.
            expect(changed.pending, where).toBeNull();
          }
          if (chance(0.05)) await table.pause(true);
          if ((await table.view()).paused) await table.pause(false);
          const playing = (await table.view()).seats.filter((s) => !s.sittingOut && s.stack > 0 && !s.leaving);
          if (playing.length < 2 || chance(0.1)) await sitDown();
          if ((await table.view()).seats.filter((s) => !s.sittingOut && s.stack > 0 && !s.leaving).length >= 2) {
            await table.dealNow();
          }
        }
        await checkInvariants(table, where);
      }

      // Wind the game up: everyone is paid out and the session nets to zero.
      await table.end(true);
      for (let i = 0; i < 400; i++) {
        const v = await table.view();
        if (v.phase === 'closed') break;
        if (v.phase === 'decide') await table.expireVote();
        else if (v.toAct !== null) await timeOut();
        else await table.dealNow();
      }
      const done = await table.view();
      expect(done.phase, `game ${games} would not close`).toBe('closed');
      expect(done.seats).toEqual([]);
      const net = done.entries.reduce((sum, e) => sum + e.cashedOut - e.boughtIn, 0);
      expect(net, `game ${games} doesn't net to zero`).toBe(0);
    }

    console.log(
      `fuzz: ${hands} hands, ${games} tables, ${actions} player actions, ${twice} run twice, ` +
        `${rabbits} times the rest of the board shown, seed ${SEED}`,
    );
    // With run it twice on at most tables and players mostly saying yes, a
    // run this long should see plenty of it -- or the vote isn't working.
    if (HANDS >= 200) expect(twice).toBeGreaterThan(0);
    // Likewise folded hands at tables that show what would have come.
    if (HANDS >= 200) expect(rabbits).toBeGreaterThan(0);
  }, 600_000);
});
