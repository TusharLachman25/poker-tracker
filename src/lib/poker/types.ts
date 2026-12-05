/**
 * The shapes the poker functions in supabase/schema.sql return. All money is
 * integer cents, like the rest of the app. Times are epoch milliseconds on
 * the server's clock (see `serverNow`).
 */

export type Phase = 'waiting' | 'preflop' | 'flop' | 'turn' | 'river' | 'decide' | 'showdown' | 'closed';

/** Betting rounds: someone may have the turn. */
export const BETTING: ReadonlySet<Phase> = new Set<Phase>(['preflop', 'flop', 'turn', 'river']);

/** A hand is being played: betting, or everyone all-in deciding how to run it. */
export const IN_PLAY: ReadonlySet<Phase> = new Set<Phase>([...BETTING, 'decide']);

/**
 * The house rules the host sets. A small blind of 0 is a single-blind game.
 * `anyRaise` drops the minimum raise; `autoDeal` deals each hand by itself
 * `dealDelay` seconds after the last, instead of waiting for the host.
 */
export interface PokerSettings {
  name: string;
  smallBlind: number;
  bigBlind: number;
  buyIn: number;
  maxSeats: number;
  /** 0 for no limit. */
  turnSeconds: number;
  anyRaise: boolean;
  runTwice: boolean;
  autoDeal: boolean;
  dealDelay: number;
  /**
   * After everyone folds, the rest of the board -- what would have come --
   * never, always, or when someone at the table asks. Missing from a
   * database still on 1.6, which never shows it.
   */
  rabbitHunt?: RabbitHunt;
}

export type RabbitHunt = 'never' | 'always' | 'ask';

export interface PokerSeat {
  seat: number;
  name: string;
  /** The ledger player sitting here. */
  playerId: string;
  stack: number;
  /** In front of them this betting round. */
  bet: number;
  /** Dealt into the hand in play (and still counted after folding). */
  inHand: boolean;
  folded: boolean;
  allIn: boolean;
  sittingOut: boolean;
  /** Left mid-hand; gone once it's over. */
  leaving: boolean;
  lastSeen: number;
  /** Their answer to "run it twice?" while deciding: null until they say. */
  ritVote: boolean | null;
  isMe: boolean;
}

/** What only the player in this seat gets told. */
export interface PokerMe {
  seat: number;
  cards: number[] | null;
  /** "Two pair, kings and sevens", once the flop is out. */
  best: string | null;
  isTurn: boolean;
  /** Your turn, on a clock the host hasn't called: another minute is yours to take. */
  canExtend?: boolean;
  toCall: number;
  canCheck: boolean;
  canCall: boolean;
  canRaise: boolean;
  /** Raises are to a total for the round, not by an increment. */
  minRaiseTo: number;
  maxRaiseTo: number;
  canRebuy: boolean;
  sittingOut: boolean;
  /** Still in an all-in hand that's deciding, and hasn't answered yet. */
  canVote: boolean;
  vote: boolean | null;
  /** What they've lined up for when their turn comes, this round of betting. */
  preAction: { kind: PreAction; amount: number | null } | null;
  /** The hand's over and nobody has seen their cards: they may turn them over. */
  canShow: boolean;
  /** Everyone folded before the river, and the table shows the rest when asked: they may ask. */
  canRabbit?: boolean;
}

/**
 * Lined up before your turn: check or fold; check (dropped if a bet comes);
 * call exactly this much (dropped if the bet moves); or call whatever it is.
 */
export type PreAction = 'checkfold' | 'check' | 'call' | 'callany';

export interface PokerPot {
  amount: number;
  /** Winners, in order round the table from the button. */
  seats: number[];
  names: string[];
  /** The winning hand's name; null when everyone else folded. */
  hand: string | null;
  /** Which board it was won on, when the hand was run twice. */
  run: 1 | 2 | null;
}

export interface PokerResult {
  handNo: number;
  board: number[];
  /** The second board, when it was run twice; otherwise empty. */
  board2: number[];
  twice: boolean;
  /** Hands turned over at showdown. Empty when the pot wasn't contested. */
  shown: { seat: number; name: string; cards: number[]; hand: string; hand2: string | null }[];
  /** Cards players chose to show afterwards: a bluff, or a fold. */
  flipped?: { seat: number; name: string; cards: number[] }[];
  /** How many board cards were out when the betting stopped, if the rest was run out. */
  runoutFrom: number | null;
  /** Whoever was left when everyone else folded. */
  uncontested?: { seat: number; name: string };
  /**
   * After a fold before the river, the rest of the board as it would have
   * come, once it's shown: it changes nothing.
   */
  rabbit?: number[];
  /**
   * Main pot first, then side pots; run twice, each one's two halves in turn.
   * Empty for a walk: everyone folded to a single blind, which went back.
   */
  pots: PokerPot[];
}

export interface PokerEvent {
  id: number;
  handNo: number;
  at: number;
  k: string;
  seat?: number;
  name?: string | null;
  names?: string[];
  amount?: number;
  allIn?: boolean;
  street?: string;
  cards?: number[];
  hand?: string | null;
  hand2?: string | null;
  run?: 1 | 2 | null;
  twice?: boolean;
  later?: boolean;
  changes?: Partial<PokerSettings>;
  /** Who called the clock. */
  by?: string | null;
}

/** What one person has put on and taken off the table. */
export interface PokerEntry {
  playerId: string;
  name: string;
  boughtIn: number;
  cashedOut: number;
  /** Chips in front of them now, if still seated. */
  stack: number;
}

export interface PokerTableState {
  id: string;
  name: string;
  /** The blinds and rule in force now; see `settings` for any change to come. */
  smallBlind: number;
  bigBlind: number;
  buyIn: number;
  maxSeats: number;
  turnSeconds: number;
  anyRaise: boolean;
  runTwice: boolean;
  autoDeal: boolean;
  dealDelay: number;
  paused: boolean;
  /** Everything the host has set, including blinds that start next hand. */
  settings: PokerSettings;
  /** Blinds or raise rule waiting for the next hand. */
  pending: Partial<PokerSettings> | null;
  host: { playerId: string | null; name: string | null; away: boolean };
  /** This phone hosts the table. */
  isHost: boolean;
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  closedAt: number | null;
  endRequested: boolean;
  handNo: number;
  phase: Phase;
  button: number | null;
  board: number[];
  board2: number[];
  /** Everything in the middle, this round's bets included. */
  pot: number;
  currentBet: number;
  minRaise: number;
  toAct: number | null;
  /**
   * When the player to act runs out of time -- or, while deciding, the vote
   * does. Null with no time limit, until the host calls the clock.
   */
  deadline: number | null;
  /** When the player to act began thinking. (Absent from a 1.4 database.) */
  turnStarted?: number | null;
  /** The host has called the clock on the player to act. */
  clock?: boolean;
  /** Who posted this hand's blinds: no small blind at a single-blind table. */
  sbSeat?: number | null;
  bbSeat?: number | null;
  nextHandAt: number | null;
  /** Hands turned face up while all-in players decide how to run it. */
  revealed: { seat: number; cards: number[] }[];
  lastResult: PokerResult | null;
  version: number;
  serverNow: number;
  seats: PokerSeat[];
  me: PokerMe | null;
  log: PokerEvent[];
  entries: PokerEntry[];
  /** Set by a view that moved the game on (a timeout, the next deal). */
  ticked?: boolean;
}

export interface PokerTableSummary {
  id: string;
  name: string;
  smallBlind: number;
  bigBlind: number;
  buyIn: number;
  maxSeats: number;
  turnSeconds: number;
  anyRaise: boolean;
  runTwice: boolean;
  autoDeal: boolean;
  /** Missing from a database still on 1.6. */
  rabbitHunt?: RabbitHunt;
  paused: boolean;
  hostPlayerId: string | null;
  hostName: string | null;
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  closedAt: number | null;
  handNo: number;
  phase: Phase;
  seated: { seat: number; name: string; playerId: string; stack: number }[];
  entries: { playerId: string; name: string; boughtIn: number; cashedOut: number }[];
}

export type PokerAction = 'fold' | 'check' | 'call' | 'raise';
