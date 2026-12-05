import { describe, expect, it } from 'vitest';
import { TIMING, tableFx, winFx, type Geometry } from '../poker/fx';
import type { PokerEvent, PokerResult, PokerSeat, PokerTableState } from '../poker/types';

/** Each seat at x = seat number, so a flight's ends say whose they are. */
const geo: Geometry = {
  seat: (s) => ({ x: s, y: 0 }),
  cards: (s) => ({ x: s, y: 1 }),
  bet: (s) => ({ x: s, y: 2 }),
  pot: { x: 50, y: 50 },
  deck: { x: 50, y: 40 },
  muck: { x: 50, y: 45 },
};

const NOW = 1_000_000;

function seat(n: number, over: Partial<PokerSeat> = {}): PokerSeat {
  return {
    seat: n, playerId: `p${n}`, name: `P${n}`, stack: 1000, bet: 0, inHand: true, folded: false,
    allIn: false, sittingOut: false, leaving: false, isMe: false, lastSeen: NOW, ritVote: null,
    ...over,
  } as PokerSeat;
}

let nextId = 1;
const ev = (e: Partial<PokerEvent>): PokerEvent => ({ id: nextId++, handNo: 1, at: NOW, k: 'check', ...e });

function table(over: Partial<PokerTableState> = {}): PokerTableState {
  return {
    id: 't1', version: 1, handNo: 1, phase: 'preflop', button: 0, maxSeats: 6, board: [], board2: [],
    pot: 15, currentBet: 10, minRaise: 10, toAct: 0, deadline: null, nextHandAt: null, serverNow: NOW,
    seats: [seat(0), seat(1, { bet: 5 }), seat(2, { bet: 10 })], me: null, log: [], lastResult: null,
    ...over,
  } as PokerTableState;
}

/** The same table a moment later, with these events since. */
function later(prev: PokerTableState, over: Partial<PokerTableState>, events: Partial<PokerEvent>[]): PokerTableState {
  return table({ ...prev, version: prev.version + 1, ...over, log: [...prev.log, ...events.map(ev)] });
}

describe('what moves on the table', () => {
  it('nothing, the first time a phone sees the table', () => {
    expect(tableFx(null, table(), geo).flights).toEqual([]);
  });

  it('nothing, when a phone is catching up after a sleep', () => {
    const prev = table({ log: [ev({ k: 'call' })] });
    const next = later(prev, { seats: [seat(0, { bet: 10 }), seat(1, { bet: 5 }), seat(2, { bet: 10 })] }, [
      { k: 'call', seat: 0, at: NOW - 30_000 },
    ]);
    expect(tableFx(prev, next, geo)).toMatchObject({ flights: [], cues: [] });
  });

  it('chips from a player into their bet, as they call', () => {
    const prev = table({ log: [ev({ k: 'bb' })] });
    const next = later(prev, { seats: [seat(0, { bet: 10 }), seat(1, { bet: 5 }), seat(2, { bet: 10 })] }, [
      { k: 'call', seat: 0, amount: 10 },
    ]);
    const fx = tableFx(prev, next, geo);
    expect(fx.flights).toHaveLength(1);
    expect(fx.flights[0]).toMatchObject({ kind: 'chips', from: geo.seat(0), to: geo.bet(0) });
    expect(fx.cues).toEqual([{ delay: 0, sound: 'chip' }]);
  });

  it('a stack of chips for an all-in', () => {
    const prev = table({ log: [ev({ k: 'bb' })] });
    const next = later(prev, { seats: [seat(0, { bet: 1000, stack: 0, allIn: true }), seat(1, { bet: 5 }), seat(2, { bet: 10 })] }, [
      { k: 'raise', seat: 0, amount: 1000, allIn: true },
    ]);
    expect(tableFx(prev, next, geo).cues).toEqual([{ delay: 0, sound: 'chips' }]);
  });

  it('folded cards into the muck, except your own', () => {
    const prev = table({ log: [ev({ k: 'bb' })], seats: [seat(0, { isMe: true }), seat(1, { bet: 5 }), seat(2, { bet: 10 })] });
    const next = later(prev, { seats: [seat(0, { isMe: true, folded: true }), seat(1, { bet: 5, folded: true }), seat(2, { bet: 10 })] }, [
      { k: 'fold', seat: 0 },
      { k: 'fold', seat: 1 },
    ]);
    const fx = tableFx(prev, next, geo);
    expect(fx.flights.map((f) => [f.kind, f.from.x])).toEqual([['muck', 1], ['muck', 1]]);
    expect(fx.cues.filter((c) => c.sound === 'fold')).toHaveLength(1);
  });

  it('a knock on the table for each check', () => {
    const prev = table({ phase: 'flop', board: [1, 2, 3], seats: [seat(0), seat(1), seat(2)], log: [ev({ k: 'board' })] });
    const next = later(prev, {}, [{ k: 'check', seat: 1 }, { k: 'check', seat: 2 }]);
    expect(tableFx(prev, next, geo).cues).toEqual([
      { delay: 0, sound: 'check' },
      { delay: 140, sound: 'check' },
    ]);
  });

  it('at the end of a round: the bets into the pot, then the flop turns over a card at a time', () => {
    const prev = table({ log: [ev({ k: 'bb' })], seats: [seat(0, { bet: 10 }), seat(1, { bet: 10 }), seat(2, { bet: 10 })] });
    const next = later(prev, { phase: 'flop', board: [7, 8, 9], seats: [seat(0), seat(1), seat(2)], currentBet: 0 }, [
      { k: 'check', seat: 2 },
      { k: 'board', street: 'flop', cards: [7, 8, 9] },
    ]);
    const fx = tableFx(prev, next, geo);
    const sweeps = fx.flights.filter((f) => f.to === geo.pot);
    expect(sweeps.map((f) => f.from.x)).toEqual([0, 1, 2]);
    // No chips fly out to the new, empty bets.
    expect(fx.flights.every((f) => f.to === geo.pot)).toBe(true);
    const start = TIMING.sweep + 60;
    expect([...fx.board!.delays]).toEqual([
      [0, start],
      [1, start + TIMING.flipGap],
      [2, start + 2 * TIMING.flipGap],
    ]);
    expect(fx.cues.filter((c) => c.sound === 'flip')).toHaveLength(3);
  });

  it('only the new card on the turn', () => {
    const prev = table({ phase: 'flop', board: [7, 8, 9], seats: [seat(0), seat(1), seat(2)], log: [ev({ k: 'board' })] });
    const next = later(prev, { phase: 'turn', board: [7, 8, 9, 10] }, [{ k: 'check', seat: 0 }, { k: 'board', street: 'turn' }]);
    expect([...tableFx(prev, next, geo).board!.delays]).toEqual([[3, 0]]);
  });

  it('leaves an all-in runout to reveal itself on screen', () => {
    const prev = table({ log: [ev({ k: 'bb' })], seats: [seat(0, { bet: 1000, allIn: true }), seat(1, { bet: 1000, allIn: true })] });
    const next = later(prev, { phase: 'showdown', board: [1, 2, 3, 4, 5], seats: [seat(0), seat(1)] }, [{ k: 'win', seat: 0 }]);
    const fx = tableFx(prev, next, geo);
    expect(fx.board).toBeNull();
    expect(fx.flights.filter((f) => f.to === geo.pot)).toHaveLength(2);
  });

  it('after a fold: the bets into the pot, then the rest of the board turns over, a card at a time', () => {
    const prev = table({ phase: 'flop', board: [7, 8, 9], log: [ev({ k: 'board' })], seats: [seat(0, { bet: 20 }), seat(1), seat(2)] });
    const result = { handNo: 1, board: [7, 8, 9], board2: [], twice: false, shown: [], runoutFrom: null, pots: [], rabbit: [10, 11] };
    const next = later(prev, { phase: 'showdown', seats: [seat(0), seat(1), seat(2)], lastResult: result }, [
      { k: 'fold', seat: 2 },
      { k: 'win', seat: 0 },
      { k: 'rabbit', name: null, cards: [10, 11] },
    ]);
    const fx = tableFx(prev, next, geo);
    expect(fx.flights.filter((f) => f.to === geo.pot)).toHaveLength(1);
    const start = TIMING.sweep + 60 + TIMING.rabbit;
    expect([...fx.board!.delays]).toEqual([
      [3, start],
      [4, start + TIMING.flipGap],
    ]);
    expect(fx.cues.filter((c) => c.sound === 'flip')).toHaveLength(2);
  });

  it('turns the rest over straight away when someone asks for it', () => {
    const result = { handNo: 1, board: [7, 8, 9], board2: [], twice: false, shown: [], runoutFrom: null, pots: [] };
    const prev = table({ phase: 'showdown', board: [7, 8, 9], lastResult: result, log: [ev({ k: 'win' })] });
    const next = later(prev, { lastResult: { ...result, rabbit: [10, 11] } }, [{ k: 'rabbit', name: 'Ana', cards: [10, 11] }]);
    expect([...tableFx(prev, next, geo).board!.delays]).toEqual([
      [3, 0],
      [4, TIMING.flipGap],
    ]);
    // Not for a phone opening the table afterwards.
    expect(tableFx(null, next, geo).board).toBeNull();
  });

  it('a new hand: the blinds go in, then two cards each, from the player after the button', () => {
    const prev = table({ phase: 'showdown', handNo: 1, seats: [seat(0), seat(2), seat(4, { isMe: true })], log: [ev({ k: 'win' })] });
    const next = later(
      prev,
      {
        phase: 'preflop', handNo: 2, button: 2,
        seats: [seat(0, { bet: 10 }), seat(2), seat(4, { bet: 5, isMe: true })],
        me: { seat: 4 } as PokerTableState['me'],
      },
      [
        { k: 'hand', handNo: 2, seat: 2 },
        { k: 'sb', handNo: 2, seat: 4, amount: 5 },
        { k: 'bb', handNo: 2, seat: 0, amount: 10 },
      ],
    );
    const fx = tableFx(prev, next, geo);
    const blinds = fx.flights.filter((f) => f.kind === 'chips');
    expect(blinds.map((f) => f.from.x)).toEqual([4, 0]);
    const cards = fx.flights.filter((f) => f.kind === 'card');
    // Seat 4 (after the button on 2), then 0, then 2 -- twice round.
    expect(cards.map((f) => f.to.x)).toEqual([4, 0, 2, 4, 0, 2]);
    // Everyone else's land on their cards; yours at your seat.
    expect(cards[0].to).toEqual(geo.seat(4));
    expect(cards[1].to).toEqual(geo.cards(0));
    expect(cards.every((f, i) => f.delay === TIMING.blinds + i * TIMING.stagger)).toBe(true);
    const land = (k: number) => TIMING.blinds + k * TIMING.stagger + TIMING.cardFlight;
    expect(fx.deal).toEqual({ handNo: 2, lands: new Map([[4, [land(0), land(3)]], [0, [land(1), land(4)]], [2, [land(2), land(5)]]]) });
    expect(fx.cues.filter((c) => c.sound === 'deal')).toHaveLength(6);
  });

  it('nothing for a hand it missed the start of', () => {
    const prev = table({ phase: 'showdown', handNo: 1, log: [ev({ k: 'win' })] });
    const next = later(prev, { phase: 'preflop', handNo: 3 }, [{ k: 'hand', handNo: 3 }]);
    expect(tableFx(prev, next, geo).flights).toEqual([]);
  });

  it('the pot to its winners, a pot at a time', () => {
    const result = {
      handNo: 4,
      pots: [
        { amount: 300, seats: [1], names: ['P1'], hand: 'Flush', run: null },
        { amount: 200, seats: [1, 3], names: ['P1', 'P3'], hand: 'Pair', run: null },
      ],
    } as unknown as PokerResult;
    const fx = winFx(result, geo, 100, 3);
    expect(fx.flights.map((f) => [f.to.x, f.delay])).toEqual([
      [1, 100],
      [1, 320],
      [3, 320],
    ]);
    // Seat 3 won a share: their phone plays the fanfare.
    expect(fx.cues.map((c) => c.sound)).toEqual(['chips', 'win']);
    // Everyone else just hears the chips go.
    expect(winFx(result, geo, 100, 2).cues.map((c) => c.sound)).toEqual(['chips']);
    expect(winFx(result, geo, 100, null).cues.map((c) => c.sound)).toEqual(['chips']);
  });
});
