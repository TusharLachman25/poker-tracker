import { isoDate } from '../dates';
import { money, parseMoney } from '../money';
import type { Session } from '../types';
import type { PokerMe, PokerTableState, PokerTableSummary } from './types';

/**
 * A finished table becomes one session in the ledger, under an id derived
 * from the table's. Every phone that records it writes the same record, so
 * the sync merge folds them into one rather than counting the night twice.
 */
export const onlineSessionId = (tableId: string): string => `online-${tableId}`;

/**
 * "0.05/0.10" -> 5 and 10 cents; a single amount, "0.10", is a single blind
 * (small 0). Anything unreadable gives the 5/10 default.
 */
export function parseStakes(text: string): { small: number; big: number } {
  const parts = String(text ?? '').split('/');
  // A lone amount, and nothing else ("0.10", "$0.10"): free text like
  // "$20 rebuy" is a note, not a blind.
  const single = /^\s*[^\d\s./-]?\s*(\d+(?:\.\d+)?)\s*$/.exec(String(text ?? ''));
  if (parts.length === 1 && single) {
    const big = parseMoney(single[1]);
    if (big > 0) return { small: 0, big };
  } else if (parts.length === 2) {
    const small = parseMoney(parts[0]);
    const big = parseMoney(parts[1]);
    if (small > 0 && big >= small) return { small, big };
  }
  return { small: 5, big: 10 };
}

/**
 * 5 and 10 cents -> "0.05/0.10"; 100 and 200 -> "1/2"; a single blind of 10
 * -> "0.10". The form the stakes setting uses.
 */
export function stakesText(small: number, big: number): string {
  const part = (cents: number) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));
  return small > 0 ? `${part(small)}/${part(big)}` : part(big);
}

/** "$0.05/$0.10", or "$0.10 blind" in a single-blind game. */
export function blindsLabel(t: { smallBlind: number; bigBlind: number }, currency: string): string {
  return t.smallBlind > 0
    ? `${money(t.smallBlind, currency)}/${money(t.bigBlind, currency)}`
    : `${money(t.bigBlind, currency)} blind`;
}

/**
 * The smallest sensible step for bet sizes: the small blind, or half the
 * blind in a single-blind game.
 */
export function chipStep(t: { smallBlind: number; bigBlind: number }): number {
  return Math.max(1, t.smallBlind > 0 ? t.smallBlind : Math.round(t.bigBlind / 2));
}

type Finished = Pick<
  PokerTableSummary,
  'id' | 'name' | 'smallBlind' | 'bigBlind' | 'createdAt' | 'startedAt' | 'closedAt' | 'handNo' | 'entries'
>;

/** The night as it goes into the ledger, or null if it's not over or no cards were dealt. */
export function sessionFromTable(t: Finished): Session | null {
  if (!t.closedAt || t.handNo < 1) return null;
  const entries = t.entries
    .filter((e) => e.boughtIn !== 0 || e.cashedOut !== 0)
    .map((e) => ({ playerId: e.playerId, buyIn: e.boughtIn, cashOut: e.cashedOut }));
  if (entries.length === 0) return null;

  const start = t.startedAt ?? t.createdAt;
  const minutes = Math.round((t.closedAt - start) / 60_000);
  return {
    id: onlineSessionId(t.id),
    date: isoDate(start),
    name: t.name,
    location: 'Online',
    gameType: 'nlh',
    stakes: stakesText(t.smallBlind, t.bigBlind),
    durationMins: minutes > 0 ? minutes : undefined,
    notes: `Played online in the app · ${t.handNo} hand${t.handNo === 1 ? '' : 's'}`,
    entries,
    // Dated by the game's end, not by when a phone filed it: every phone files
    // the very same record, and deleting the game -- later, by definition --
    // always wins over a phone that was behind and files it late.
    updatedAt: t.closedAt,
  };
}

/** The same table, from the shape the table screen holds. */
export function summaryOf(state: PokerTableState): Finished {
  return {
    id: state.id,
    name: state.name,
    smallBlind: state.smallBlind,
    bigBlind: state.bigBlind,
    createdAt: state.createdAt,
    startedAt: state.startedAt,
    closedAt: state.closedAt,
    handNo: state.handNo,
    entries: state.entries,
  };
}

/**
 * How long this phone should wait before recording a finished game.
 *
 * Everyone who played sees the game end at the same moment, and if they all
 * recorded it at once the activity log would say so several times over. So
 * one of them, the one with the lowest player id, records it straight away.
 * Everyone else waits long enough for that to have synced, and only records
 * it if it still hasn't arrived: someone has to, even if that phone died.
 */
export function recordDelay(t: Pick<PokerTableSummary, 'entries'>, whoAmI: string): number {
  const ids = t.entries.map((e) => e.playerId).sort();
  if (whoAmI && ids[0] === whoAmI) return 0;
  return 15_000 + Math.floor(Math.random() * 5_000);
}

/**
 * One-tap raise sizes, as amounts to raise *to*. A pot-sized raise is the
 * call plus the pot after calling. Each is rounded to the small blind and
 * kept within what's allowed; a size that would be all-in is labelled so.
 */
export function raisePresets(
  state: Pick<PokerTableState, 'pot' | 'currentBet' | 'smallBlind' | 'bigBlind'>,
  me: Pick<PokerMe, 'toCall' | 'minRaiseTo' | 'maxRaiseTo'>,
): { label: string; amount: number }[] {
  const { minRaiseTo: min, maxRaiseTo: max } = me;
  if (max <= 0) return [];
  const step = chipStep(state);
  const potAfterCall = state.pot + me.toCall;
  const size = (fraction: number) => {
    const raw = state.currentBet + potAfterCall * fraction;
    return Math.min(max, Math.max(min, Math.round(raw / step) * step));
  };

  const out: { label: string; amount: number }[] = [];
  const add = (label: string, amount: number) => {
    if (out.some((p) => p.amount === amount)) return;
    out.push({ label: amount === max ? 'All-in' : label, amount });
  };
  add('Min', min);
  add('½ pot', size(0.5));
  add('¾ pot', size(0.75));
  add('Pot', size(1));
  add('All-in', max);
  return out.sort((a, b) => a.amount - b.amount);
}
