/**
 * What moves on the table when something happens: cards dealt round the
 * table, chips into a bet and on into the pot, folded cards into the muck,
 * the pot to whoever won it. Worked out from two states the phone saw one
 * after the other, as plain data -- the table screen draws it.
 *
 * Only what has just happened moves. Opening a table, or a phone waking up
 * after a sleep, just shows where things stand.
 */
import type { PokerResult, PokerTableState } from './types';

export interface Point {
  x: number;
  y: number;
}

/** Where things are, in pixels from the top left of the play area (see layout.ts). */
export interface Geometry {
  /** A player's name plate. */
  seat(seat: number): Point;
  /** Their cards, just above it. */
  cards(seat: number): Point;
  /** Their chips in front of them. */
  bet(seat: number): Point;
  pot: Point;
  deck: Point;
  muck: Point;
}

export type SfxKind = 'deal' | 'chip' | 'chips' | 'check' | 'fold' | 'flip' | 'win';

export interface Flight {
  id: string;
  kind: 'card' | 'chips' | 'muck';
  from: Point;
  to: Point;
  /** ms until it sets off, and how long it takes to get there. */
  delay: number;
  duration: number;
}

export interface Cue {
  delay: number;
  sound: SfxKind;
}

export interface TableFx {
  flights: Flight[];
  cues: Cue[];
  /** A new hand: when each player's two cards land, in ms from now. */
  deal: { handNo: number; lands: Map<number, [number, number]> } | null;
  /** New board cards: when each turns over, by position on the board. */
  board: { handNo: number; delays: Map<number, number> } | null;
}

export const TIMING = {
  /** Between one card leaving the deck and the next. */
  stagger: 75,
  cardFlight: 320,
  chipFlight: 300,
  /** Bets into the pot at the end of a round. */
  sweep: 340,
  /** The blinds go in before the cards come out. */
  blinds: 260,
  /** Between the cards of the flop turning over. */
  flipGap: 130,
  /** After everyone folds, before the rest of the board turns over anyway. */
  rabbit: 450,
};

const BETTING = new Set(['preflop', 'flop', 'turn', 'river']);
const NONE: TableFx = { flights: [], cues: [], deal: null, board: null };

/** Events this phone hasn't seen, if it's seeing them as they happen. */
function freshEvents(prev: PokerTableState, next: PokerTableState) {
  const seen = prev.log.reduce((m, e) => Math.max(m, e.id), 0);
  const fresh = next.log.filter((e) => e.id > seen);
  // A long gap, or a pile of events at once: the phone was asleep or the
  // network away, and replaying it all would only hold the game up.
  if (fresh.length === 0 || fresh.length > 30) return null;
  if (fresh.some((e) => next.serverNow - e.at > 6_000)) return null;
  return fresh;
}

export function tableFx(prev: PokerTableState | null, next: PokerTableState, geo: Geometry): TableFx {
  if (!prev || prev.id !== next.id) return NONE;
  const fresh = freshEvents(prev, next);
  if (!fresh) return NONE;

  const fx: TableFx = { flights: [], cues: [], deal: null, board: null };
  const id = (what: string) => `${next.version}:${what}`;

  // --- A new hand: the blinds go in, then the cards go round. ---------------
  if (next.handNo !== prev.handNo) {
    const started = fresh.find((e) => e.k === 'hand' && e.handNo === next.handNo);
    if (!started || next.handNo !== prev.handNo + 1) return NONE;

    const blinds = fresh.filter((e) => (e.k === 'sb' || e.k === 'bb') && e.handNo === next.handNo && e.seat !== undefined);
    blinds.forEach((e, i) => {
      fx.flights.push({
        id: id(`blind-${e.seat}`), kind: 'chips', from: geo.seat(e.seat!), to: geo.bet(e.seat!),
        delay: i * 90, duration: TIMING.chipFlight,
      });
      fx.cues.push({ delay: i * 90, sound: 'chip' });
    });

    // Round the table from the player after the button, twice -- the order
    // the server dealt them.
    const max = next.maxSeats;
    const button = next.button ?? 0;
    const order = next.seats
      .filter((s) => s.inHand)
      .map((s) => s.seat)
      .sort((a, b) => ((a - button - 1 + max) % max) - ((b - button - 1 + max) % max));
    const lands = new Map<number, [number, number]>();
    order.forEach((seat) => lands.set(seat, [0, 0]));
    for (let k = 0; k < order.length * 2; k++) {
      const seat = order[k % order.length];
      const round = k < order.length ? 0 : 1;
      const delay = TIMING.blinds + k * TIMING.stagger;
      const mine = next.me?.seat === seat;
      fx.flights.push({
        id: id(`deal-${seat}-${round}`), kind: 'card', from: geo.deck, to: mine ? geo.seat(seat) : geo.cards(seat),
        delay, duration: TIMING.cardFlight,
      });
      fx.cues.push({ delay, sound: 'deal' });
      lands.get(seat)![round] = delay + TIMING.cardFlight;
    }
    fx.deal = { handNo: next.handNo, lands };
    return fx;
  }

  // --- The same hand, moving on. ---------------------------------------------
  const before = new Map(prev.seats.map((s) => [s.seat, s]));
  const streetDone = prev.phase !== next.phase && BETTING.has(prev.phase);

  for (const s of next.seats) {
    const was = before.get(s.seat);
    if (!was) continue;
    // Chips going in, on the same round of betting.
    if (!streetDone && BETTING.has(next.phase) && s.bet > was.bet) {
      fx.flights.push({
        id: id(`bet-${s.seat}`), kind: 'chips', from: geo.seat(s.seat), to: geo.bet(s.seat),
        delay: 0, duration: TIMING.chipFlight,
      });
      fx.cues.push({ delay: 0, sound: s.allIn ? 'chips' : 'chip' });
    }
    // Cards into the muck. Your own fold shows on your own cards instead.
    if (s.inHand && s.folded && !was.folded && !s.isMe) {
      for (const i of [0, 1]) {
        fx.flights.push({
          id: id(`muck-${s.seat}-${i}`), kind: 'muck', from: geo.cards(s.seat), to: geo.muck,
          delay: i * 60, duration: 360,
        });
      }
      fx.cues.push({ delay: 0, sound: 'fold' });
    }
  }

  fresh
    .filter((e) => e.k === 'check' && e.handNo === next.handNo)
    .forEach((_, i) => fx.cues.push({ delay: i * 140, sound: 'check' }));

  // The round is over: what's in front of everyone goes into the middle,
  // and the next cards turn over once it has.
  if (streetDone) {
    const swept = prev.seats.filter((s) => s.bet > 0);
    swept.forEach((s, i) => {
      fx.flights.push({
        id: id(`sweep-${s.seat}`), kind: 'chips', from: geo.bet(s.seat), to: geo.pot,
        delay: i * 40, duration: TIMING.sweep,
      });
    });
    if (swept.length > 0) fx.cues.push({ delay: 60, sound: 'chips' });

    // A street dealt for betting on. (An all-in runout reveals itself a
    // street at a time on the screen, each card as it comes.)
    if (BETTING.has(next.phase) && next.board.length > prev.board.length) {
      const start = swept.length > 0 ? TIMING.sweep + 60 : 0;
      const delays = new Map<number, number>();
      for (let i = prev.board.length; i < next.board.length; i++) {
        const delay = start + (i - prev.board.length) * TIMING.flipGap;
        delays.set(i, delay);
        fx.cues.push({ delay, sound: 'flip' });
      }
      fx.board = { handNo: next.handNo, delays };
    }
  }

  // After a fold, the rest of the board turning over -- just to see: as
  // the hand ends, or when someone asks.
  const rest = next.phase === 'showdown' ? next.lastResult?.rabbit : undefined;
  if (rest?.length && fresh.some((e) => e.k === 'rabbit' && e.handNo === next.handNo)) {
    const from = next.lastResult!.board.length;
    const start = streetDone ? TIMING.sweep + 60 + TIMING.rabbit : 0;
    const delays = new Map<number, number>();
    rest.forEach((_, i) => {
      const delay = start + i * TIMING.flipGap;
      delays.set(from + i, delay);
      fx.cues.push({ delay, sound: 'flip' });
    });
    fx.board = { handNo: next.handNo, delays };
  }

  return fx;
}

/**
 * The pot going to whoever won it, once the result is on screen: each pot
 * (and each half of a pot run twice) to its winners in turn. Everyone
 * hears the chips; the little fanfare is for the winner's phone.
 */
export function winFx(
  result: PokerResult,
  geo: Geometry,
  after = 0,
  mySeat: number | null = null,
): Pick<TableFx, 'flights' | 'cues'> {
  const flights: Flight[] = [];
  const cues: Cue[] = [];
  result.pots.forEach((p, i) => {
    for (const seat of p.seats) {
      flights.push({
        id: `win-${result.handNo}-${i}-${seat}`, kind: 'chips', from: geo.pot, to: geo.seat(seat),
        delay: after + i * 220, duration: 480,
      });
    }
  });
  if (flights.length > 0) cues.push({ delay: after, sound: 'chips' });
  if (mySeat !== null && result.pots.some((p) => p.seats.includes(mySeat))) cues.push({ delay: after + 180, sound: 'win' });
  return { flights, cues };
}
