import { client } from '../sync';
import type { SyncConfig } from '../types';
import type { PokerAction, PokerSettings, PokerTableState, PokerTableSummary, PreAction } from './types';

/**
 * What went wrong, sorted by what the person can do about it:
 *  - setup:   the group's database hasn't got the poker functions yet
 *  - auth:    the stored password no longer opens the group
 *  - network: no connection, so try again shortly
 *  - game:    the table said no ("It's not your turn"), in words worth showing
 */
export class PokerError extends Error {
  readonly kind: 'setup' | 'auth' | 'network' | 'game';

  constructor(message: string, kind: PokerError['kind']) {
    super(message);
    this.kind = kind;
  }
}

/**
 * Shown when the group's database doesn't have the functions this version
 * calls: online play was never set up, or the app is newer than the last
 * time the schema was run. The fix is the same either way.
 */
export const SETUP_MESSAGE =
  "Your group's database needs a one-time update for online play. Whoever set up your group's Supabase project runs supabase/schema.sql again in its SQL Editor (it's safe to re-run, and keeps everything). SETUP.md has the steps.";

export function asPokerError(error: unknown): PokerError {
  if (error instanceof PokerError) return error;
  const e = error as { message?: string; code?: string; details?: string } | undefined;
  const message = e?.message ?? String(error);
  const code = e?.code ?? '';

  // PostgREST: "Could not find the function public.poker_view(...) in the schema cache".
  if (code === 'PGRST202' || /could not find the function|schema cache/i.test(message)) {
    return new PokerError(SETUP_MESSAGE, 'setup');
  }
  if (/invalid group name or password/i.test(message)) {
    return new PokerError(
      "This phone's group password no longer opens the group. Check Settings → Sharing.",
      'auth',
    );
  }
  if (!code && /fetch|network|load failed|offline|timed? ?out/i.test(message)) {
    return new PokerError("Can't reach your group's server. Check your connection.", 'network');
  }
  return new PokerError(message, 'game');
}

async function rpc<T>(cfg: SyncConfig, fn: string, args: Record<string, unknown>): Promise<T> {
  let result: { data: unknown; error: unknown };
  try {
    result = await (await client(cfg)).rpc(fn, { p_group: cfg.ledgerId, p_secret: cfg.secret, ...args });
  } catch (e) {
    throw asPokerError(e);
  }
  if (result.error) throw asPokerError(result.error);
  return result.data as T;
}

/** Who is acting at a table: their seat, and the host token if this phone opened it. */
export interface Caller {
  token: string | null;
  hostToken: string | null;
}

export const pokerApi = {
  list: (cfg: SyncConfig) =>
    rpc<{ serverNow: number; tables: PokerTableSummary[] }>(cfg, 'poker_list', {}),

  /** Open a table, hosted by `host`. Returns its id and this phone's host token. */
  create: (cfg: SyncConfig, settings: PokerSettings, host: { id: string; name: string }) =>
    rpc<{ id: string; hostToken: string }>(cfg, 'poker_create', {
      p_settings: settings,
      p_player_id: host.id,
      p_name: host.name,
    }),

  /**
   * The whole table, or `{ same: true }` when it is still at `known` -- with
   * whether the host is still around, which changes with time alone.
   */
  view: (cfg: SyncConfig, table: string, caller: Caller, known: number | null) =>
    rpc<PokerTableState | { same: true; version: number; hostAway: boolean }>(cfg, 'poker_view', {
      p_table: table,
      p_token: caller.token,
      p_known: known,
      p_host_token: caller.hostToken,
    }),

  sit: (cfg: SyncConfig, table: string, seat: number, player: { id: string; name: string }) =>
    rpc<{ token: string; state: PokerTableState }>(cfg, 'poker_sit', {
      p_table: table,
      p_seat: seat,
      p_player_id: player.id,
      p_name: player.name,
    }),

  act: (
    cfg: SyncConfig,
    table: string,
    token: string,
    hand: number,
    action: PokerAction,
    amount: number | null,
  ) =>
    rpc<PokerTableState>(cfg, 'poker_act', {
      p_table: table,
      p_token: token,
      p_hand: hand,
      p_action: action,
      p_amount: amount,
    }),

  rebuy: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_rebuy', { p_table: table, p_token: token }),

  sitOut: (cfg: SyncConfig, table: string, token: string, out: boolean) =>
    rpc<PokerTableState>(cfg, 'poker_sit_out', { p_table: table, p_token: token, p_out: out }),

  leave: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_leave', { p_table: table, p_token: token }),

  /** Answer "run it twice?". */
  vote: (cfg: SyncConfig, table: string, token: string, twice: boolean) =>
    rpc<PokerTableState>(cfg, 'poker_vote', { p_table: table, p_token: token, p_twice: twice }),

  /** Take over a table whose host has gone quiet. */
  claimHost: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_claim_host', { p_table: table, p_token: token }),

  /** Line up an action for when the turn comes (null clears it). */
  preAction: (cfg: SyncConfig, table: string, token: string, action: PreAction | null, amount: number | null) =>
    rpc<PokerTableState>(cfg, 'poker_pre_action', {
      p_table: table, p_token: token, p_action: action, p_amount: amount,
    }),

  /** Turn your cards over after the hand. */
  show: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_show', { p_table: table, p_token: token }),
  /** After everyone folded: turn over what the rest of the board would have been. */
  rabbit: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_rabbit', { p_table: table, p_token: token }),

  /** Another minute on your own clock. */
  extend: (cfg: SyncConfig, table: string, token: string) =>
    rpc<PokerTableState>(cfg, 'poker_extend', { p_table: table, p_token: token }),

  /** Delete a finished game from the server: the table, its results and its history. */
  deleteTable: (cfg: SyncConfig, table: string) => rpc<null>(cfg, 'poker_delete', { p_table: table }),

  // --- The host's controls -------------------------------------------------

  /** Give whoever is thinking 30 seconds, with no more time to take. */
  callClock: (cfg: SyncConfig, table: string, caller: Caller) =>
    rpc<PokerTableState>(cfg, 'poker_call_clock', {
      p_table: table, p_token: caller.token, p_host_token: caller.hostToken,
    }),

  end: (cfg: SyncConfig, table: string, caller: Caller, end: boolean) =>
    rpc<PokerTableState>(cfg, 'poker_end', {
      p_table: table, p_end: end, p_token: caller.token, p_host_token: caller.hostToken,
    }),

  settings: (cfg: SyncConfig, table: string, caller: Caller, settings: Partial<PokerSettings>) =>
    rpc<PokerTableState>(cfg, 'poker_settings', {
      p_table: table, p_token: caller.token, p_host_token: caller.hostToken, p_settings: settings,
    }),

  pause: (cfg: SyncConfig, table: string, caller: Caller, paused: boolean) =>
    rpc<PokerTableState>(cfg, 'poker_pause', {
      p_table: table, p_token: caller.token, p_host_token: caller.hostToken, p_paused: paused,
    }),

  deal: (cfg: SyncConfig, table: string, caller: Caller) =>
    rpc<PokerTableState>(cfg, 'poker_deal', {
      p_table: table, p_token: caller.token, p_host_token: caller.hostToken,
    }),
};
