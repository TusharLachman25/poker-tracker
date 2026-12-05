/**
 * Runs supabase/schema.sql in a real Postgres (PGlite, compiled to
 * WebAssembly) so the poker engine is tested exactly as it will run on the
 * group's Supabase project.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCHEMA = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');

export const GROUP = 'test-group';
export const SECRET = 'password1';

/** A database with the schema loaded and one group, `test-group`, created. */
export async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  // Supabase has these roles; the schema grants to them.
  await db.exec('create role anon; create role authenticated;');
  await db.exec(SCHEMA);
  await call(db, 'ledger_create', { p_id: GROUP, p_secret: SECRET, p_data: { players: [], sessions: [] } });
  return db;
}

/**
 * Call a public function the way the app does through PostgREST: by
 * parameter name. Postgres errors come back as rejected promises carrying the
 * message the function raised.
 */
export async function call<T = unknown>(
  db: PGlite,
  fn: string,
  args: Record<string, unknown>,
): Promise<T> {
  const names = Object.keys(args);
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
  const values = names.map((n) => {
    const v = args[n];
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  const res = await db.query<{ r: T }>(sql, values);
  return res.rows[0].r;
}

/**
 * Make the deal predictable: cards queued in `test_cards` for a seat (or for
 * the board, seat null) are dealt in order, and anything not queued is the
 * lowest card still in the deck. The first button goes to the lowest seat.
 */
export async function rigDeck(db: PGlite): Promise<void> {
  await db.exec(`
    create table if not exists test_cards (id serial primary key, seat integer, card integer not null);

    create or replace function poker.rand(p_n integer)
    returns integer language sql as $$ select 0 $$;

    create or replace function poker.deal_card(p_table text, p_seat integer)
    returns integer
    language plpgsql
    volatile
    set search_path = public
    as $$
    declare
      v_id   integer;
      v_card integer;
      v_used integer[];
    begin
      select id, card into v_id, v_card
        from test_cards where seat is not distinct from p_seat order by id limit 1;
      if found then
        delete from test_cards where id = v_id;
        return v_card;
      end if;
      select t.board || t.board2 || t.rabbit_cards
             || coalesce((select array_agg(c) from public.poker_seats s, unnest(s.hole) c
                           where s.table_id = p_table), '{}')
        into v_used from public.poker_tables t where t.id = p_table;
      select min(x) into v_card from generate_series(0, 51) x
       where x <> all (v_used) and x not in (select card from test_cards);
      return v_card;
    end;
    $$;
  `);
}

const RANKS = '23456789TJQKA';
const SUITS = 'cdhs';

/** "As" -> 51, "2c" -> 0. Rank = card / 4 + 2, suit = card % 4. */
export function card(code: string): number {
  const r = RANKS.indexOf(code[0].toUpperCase());
  const s = SUITS.indexOf(code[1].toLowerCase());
  if (r < 0 || s < 0) throw new Error(`bad card ${code}`);
  return r * 4 + s;
}

export function cards(codes: string): number[] {
  return codes.trim().split(/\s+/).map(card);
}

export function code(c: number): string {
  return RANKS[Math.floor(c / 4)] + SUITS[c % 4];
}

/** Queue hole cards per seat and the board, for the next hand to be dealt. */
export async function queueDeal(
  db: PGlite,
  holes: Record<number, string>,
  board = '',
): Promise<void> {
  for (const [seat, codes] of Object.entries(holes)) {
    for (const c of cards(codes)) {
      await db.query('insert into test_cards (seat, card) values ($1, $2)', [Number(seat), c]);
    }
  }
  if (board.trim()) {
    for (const c of cards(board)) {
      await db.query('insert into test_cards (seat, card) values (null, $1)', [c]);
    }
  }
}

export interface SeatState {
  seat: number;
  name: string;
  playerId: string;
  stack: number;
  bet: number;
  inHand: boolean;
  folded: boolean;
  allIn: boolean;
  sittingOut: boolean;
  leaving: boolean;
  isMe: boolean;
  ritVote: boolean | null;
  cards?: unknown;
}

export interface MeState {
  seat: number;
  cards: number[] | null;
  best: string | null;
  isTurn: boolean;
  canExtend: boolean;
  toCall: number;
  canCheck: boolean;
  canCall: boolean;
  canRaise: boolean;
  minRaiseTo: number;
  maxRaiseTo: number;
  canRebuy: boolean;
  sittingOut: boolean;
  canVote: boolean;
  vote: boolean | null;
  preAction: { kind: string; amount: number | null } | null;
  canShow: boolean;
  canRabbit: boolean;
}

export interface PotResult {
  amount: number;
  seats: number[];
  names: string[];
  hand: string | null;
  run: 1 | 2 | null;
}

export interface Settings {
  name: string;
  smallBlind: number;
  bigBlind: number;
  buyIn: number;
  maxSeats: number;
  turnSeconds: number;
  anyRaise: boolean;
  runTwice: boolean;
  autoDeal: boolean;
  dealDelay: number;
  rabbitHunt?: 'never' | 'always' | 'ask';
}

/**
 * The tests' default table: 5/10 blinds, 1000 buy-in, six seats. Run it
 * twice is off unless a test turns it on, so an all-in runs straight out.
 */
export const TEST_SETTINGS: Settings = {
  name: 'Test table',
  smallBlind: 5,
  bigBlind: 10,
  buyIn: 1000,
  maxSeats: 6,
  turnSeconds: 30,
  anyRaise: false,
  runTwice: false,
  autoDeal: true,
  dealDelay: 5,
};

export interface TableState {
  id: string;
  phase: string;
  handNo: number;
  button: number | null;
  board: number[];
  pot: number;
  currentBet: number;
  minRaise: number;
  toAct: number | null;
  deadline: number | null;
  turnStarted: number | null;
  clock: boolean;
  sbSeat: number | null;
  bbSeat: number | null;
  serverNow: number;
  nextHandAt: number | null;
  closedAt: number | null;
  endRequested: boolean;
  version: number;
  smallBlind: number;
  bigBlind: number;
  anyRaise: boolean;
  runTwice: boolean;
  autoDeal: boolean;
  paused: boolean;
  settings: Settings;
  pending: Partial<Settings> | null;
  host: { playerId: string | null; name: string | null; away: boolean };
  isHost: boolean;
  board2: number[];
  revealed: { seat: number; cards: number[] }[];
  seats: SeatState[];
  me: MeState | null;
  lastResult: {
    handNo: number;
    board: number[];
    board2: number[];
    twice: boolean;
    shown: { seat: number; name: string; cards: number[]; hand: string; hand2: string | null }[];
    flipped?: { seat: number; name: string; cards: number[] }[];
    runoutFrom: number | null;
    uncontested?: { seat: number; name: string };
    /** What would have come, when everyone folded before the river and it was shown. */
    rabbit?: number[];
    pots: PotResult[];
  } | null;
  log: ({ k: string; id: number; handNo: number } & Record<string, unknown>)[];
  entries: { playerId: string; name: string; boughtIn: number; cashedOut: number; stack: number }[];
  same?: boolean;
  ticked?: boolean;
}

/** A table with its own little client API, for writing scenarios tersely. */
export class Table {
  readonly tokens = new Map<number, string>();

  private constructor(
    readonly db: PGlite,
    readonly id: string,
    /** The host token the opening phone gets. */
    readonly hostToken: string,
  ) {}

  /**
   * Open a table, hosted by player `host` (who needn't sit down). Options
   * are settings on top of TEST_SETTINGS; small/big/seats/turn are short
   * names for the blinds, seats and time to act.
   */
  static async open(
    db: PGlite,
    opts: Partial<Settings> & { small?: number; big?: number; seats?: number; turn?: number; host?: string } = {},
  ): Promise<Table> {
    const { small, big, seats, turn, host, ...rest } = opts;
    const settings: Settings = {
      ...TEST_SETTINGS,
      ...(small !== undefined ? { smallBlind: small } : {}),
      ...(big !== undefined ? { bigBlind: big } : {}),
      ...(seats !== undefined ? { maxSeats: seats } : {}),
      ...(turn !== undefined ? { turnSeconds: turn } : {}),
      ...rest,
    };
    const res = await call<{ id: string; hostToken: string }>(db, 'poker_create', {
      p_group: GROUP,
      p_secret: SECRET,
      p_settings: settings,
      p_player_id: host ?? 'host',
      p_name: host ? host.toUpperCase() : 'Host',
    });
    return new Table(db, res.id, res.hostToken);
  }

  async sit(seat: number, name = `P${seat}`, playerId = `p${seat}`): Promise<string> {
    const res = await call<{ token: string; state: TableState }>(this.db, 'poker_sit', {
      p_group: GROUP,
      p_secret: SECRET,
      p_table: this.id,
      p_seat: seat,
      p_player_id: playerId,
      p_name: name,
    });
    this.tokens.set(seat, res.token);
    return res.token;
  }

  token(seat: number): string {
    const t = this.tokens.get(seat);
    if (!t) throw new Error(`nobody sat at seat ${seat}`);
    return t;
  }

  /** The table from a seat's point of view (or a spectator's, with null). */
  async view(seat: number | null = null): Promise<TableState> {
    return call<TableState>(this.db, 'poker_view', {
      p_group: GROUP,
      p_secret: SECRET,
      p_table: this.id,
      p_token: seat === null ? null : this.token(seat),
      p_known: null,
    });
  }

  async act(seat: number, action: string, amount: number | null = null): Promise<TableState> {
    const now = await this.view(seat);
    return call<TableState>(this.db, 'poker_act', {
      p_group: GROUP,
      p_secret: SECRET,
      p_table: this.id,
      p_token: this.token(seat),
      p_hand: now.handNo,
      p_action: action,
      p_amount: amount,
    });
  }

  /** Act for whoever's turn it is. */
  async actNext(action: string, amount: number | null = null): Promise<TableState> {
    const now = await this.view();
    if (now.toAct === null) throw new Error(`nobody to act (phase ${now.phase})`);
    return this.act(now.toAct, action, amount);
  }

  async rebuy(seat: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_rebuy', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
  }

  async sitOut(seat: number, out: boolean): Promise<TableState> {
    return call<TableState>(this.db, 'poker_sit_out', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat), p_out: out,
    });
  }

  async leave(seat: number): Promise<TableState> {
    const state = await call<TableState>(this.db, 'poker_leave', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
    this.tokens.delete(seat);
    return state;
  }

  /**
   * Host actions, made with the opening phone's host token -- or, given a
   * seat, with that seat's token alone (which works when it's the host
   * player sitting there).
   */
  private hostArgs(asSeat?: number) {
    return asSeat === undefined
      ? { p_token: null, p_host_token: this.hostToken }
      : { p_token: this.token(asSeat), p_host_token: null };
  }

  async end(on = true, asSeat?: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_end', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_end: on, ...this.hostArgs(asSeat),
    });
  }

  async settings(changes: Partial<Settings>, asSeat?: number): Promise<TableState> {
    const { p_token, p_host_token } = this.hostArgs(asSeat);
    return call<TableState>(this.db, 'poker_settings', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token, p_host_token, p_settings: changes,
    });
  }

  async pause(paused: boolean, asSeat?: number): Promise<TableState> {
    const { p_token, p_host_token } = this.hostArgs(asSeat);
    return call<TableState>(this.db, 'poker_pause', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token, p_host_token, p_paused: paused,
    });
  }

  async deal(asSeat?: number): Promise<TableState> {
    const { p_token, p_host_token } = this.hostArgs(asSeat);
    return call<TableState>(this.db, 'poker_deal', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token, p_host_token,
    });
  }

  async vote(seat: number, twice: boolean): Promise<TableState> {
    return call<TableState>(this.db, 'poker_vote', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat), p_twice: twice,
    });
  }

  /** Line up an action for when the turn comes; null clears it. */
  async preAction(seat: number, kind: string | null, amount: number | null = null): Promise<TableState> {
    return call<TableState>(this.db, 'poker_pre_action', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat), p_action: kind, p_amount: amount,
    });
  }

  /** Turn your cards over after the hand. */
  async show(seat: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_show', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
  }

  /** Ask to see the rest of the board after everyone folded. */
  async rabbit(seat: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_rabbit', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
  }

  /** Another minute on your own clock. */
  async extend(seat: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_extend', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
  }

  /** The host calls the clock on whoever is thinking. */
  async callClock(asSeat?: number): Promise<TableState> {
    const { p_token, p_host_token } = this.hostArgs(asSeat);
    return call<TableState>(this.db, 'poker_call_clock', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token, p_host_token,
    });
  }

  /** As if whoever is thinking had been at it this long already. */
  async thinkFor(seconds: number): Promise<void> {
    await this.db.query(
      `update poker_tables set turn_started = now() - make_interval(secs => $2) where id = $1`,
      [this.id, seconds],
    );
  }

  async claimHost(seat: number): Promise<TableState> {
    return call<TableState>(this.db, 'poker_claim_host', {
      p_group: GROUP, p_secret: SECRET, p_table: this.id, p_token: this.token(seat),
    });
  }

  /**
   * Skip the pause between hands: the next view deals. At a table where the
   * host deals, the host deals now instead.
   */
  async dealNow(): Promise<TableState> {
    const { rows } = await this.db.query<{ auto_deal: boolean; phase: string; end_requested: boolean }>(
      'select auto_deal, phase, end_requested from poker_tables where id = $1',
      [this.id],
    );
    const t = rows[0];
    if (!t.auto_deal && !t.end_requested && (t.phase === 'showdown' || t.phase === 'waiting')) {
      return this.deal();
    }
    await this.db.query(
      `update poker_tables set next_hand_at = now() - interval '1 second'
        where id = $1 and next_hand_at is not null`,
      [this.id],
    );
    return this.view();
  }

  /** Run the clock past the vote on running it twice. */
  async expireVote(): Promise<TableState> {
    await this.db.query(
      `update poker_tables set deadline = now() - interval '1 minute' where id = $1 and phase = 'decide'`,
      [this.id],
    );
    return this.view();
  }

  /** Run the clock past the current player's turn, if there is a clock. */
  async expireTurn(): Promise<TableState> {
    await this.db.query(
      `update poker_tables set deadline = now() - interval '1 minute' where id = $1 and deadline is not null`,
      [this.id],
    );
    return this.view();
  }

  async setStack(seat: number, stack: number): Promise<void> {
    // Keep the books straight: what's added to a stack was bought in.
    const { rows } = await this.db.query<{ stack: number; player_id: string }>(
      'select stack, player_id from poker_seats where table_id = $1 and seat = $2',
      [this.id, seat],
    );
    const diff = stack - rows[0].stack;
    await this.db.query('update poker_seats set stack = $3 where table_id = $1 and seat = $2', [
      this.id, seat, stack,
    ]);
    await this.db.query(
      'update poker_entries set bought_in = bought_in + $3 where table_id = $1 and player_id = $2',
      [this.id, rows[0].player_id, diff],
    );
  }

  /** Every chip ever bought in is still on the table, in a pot, or cashed out. */
  async conservation(): Promise<{ boughtIn: number; accounted: number }> {
    const { rows } = await this.db.query<{ bought: number; accounted: number }>(
      `select (select coalesce(sum(bought_in), 0) from poker_entries where table_id = $1)::int as bought,
              ((select coalesce(sum(cashed_out), 0) from poker_entries where table_id = $1)
             + (select coalesce(sum(stack + hand_bet), 0) from poker_seats where table_id = $1))::int as accounted`,
      [this.id],
    );
    return { boughtIn: rows[0].bought, accounted: rows[0].accounted };
  }

  async stacks(): Promise<Record<number, number>> {
    const { rows } = await this.db.query<{ seat: number; stack: number }>(
      'select seat, stack from poker_seats where table_id = $1 order by seat',
      [this.id],
    );
    return Object.fromEntries(rows.map((r) => [r.seat, r.stack]));
  }
}
