import { money } from '../money';
import { cardText } from './cards';
import type { PokerEvent, PokerSettings } from './types';

const STREETS: Record<string, string> = { flop: 'Flop', turn: 'Turn', river: 'River' };

/** "a and b", "a, b and c". */
function list(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** What a host's change to the table did, piece by piece. */
export function describeChanges(c: Partial<PokerSettings>, currency: string): string {
  const parts: string[] = [];
  if (c.name !== undefined) parts.push(`the table’s name to “${c.name}”`);
  if (c.smallBlind !== undefined) {
    parts.push(c.smallBlind === 0 ? 'no small blind (a single blind)' : `the small blind to ${money(c.smallBlind, currency)}`);
  }
  if (c.bigBlind !== undefined) parts.push(`the big blind to ${money(c.bigBlind, currency)}`);
  if (c.buyIn !== undefined) parts.push(`the buy-in to ${money(c.buyIn, currency)}`);
  if (c.maxSeats !== undefined) parts.push(`${c.maxSeats} seats`);
  if (c.turnSeconds !== undefined) parts.push(c.turnSeconds === 0 ? 'no time limit' : `${c.turnSeconds}s to act`);
  if (c.anyRaise !== undefined) parts.push(c.anyRaise ? 'raises of any size' : 'the usual minimum raise');
  if (c.runTwice !== undefined) parts.push(c.runTwice ? 'running it twice allowed' : 'no running it twice');
  if (c.autoDeal !== undefined) parts.push(c.autoDeal ? 'hands dealing themselves' : 'the host dealing each hand');
  if (c.dealDelay !== undefined) parts.push(`${c.dealDelay}s between hands`);
  if (c.rabbitHunt !== undefined) {
    parts.push(
      c.rabbitHunt === 'never' ? 'the rest of the board to stay hidden after a fold'
      : c.rabbitHunt === 'always' ? 'the rest of the board to show after a fold'
      : 'the rest of the board to show after a fold, when asked',
    );
  }
  return list(parts);
}

/** One line of the hand history, as a person would say it. */
export function describeEvent(e: PokerEvent, currency: string): string {
  const who = e.name || 'Someone';
  const amt = money(e.amount ?? 0, currency);
  const allIn = e.allIn ? ', all-in' : '';
  const cards = (e.cards ?? []).map(cardText).join(' ');
  const board = e.run ? `Board ${e.run}: ` : '';

  switch (e.k) {
    case 'open':
      return `${who} opened the table`;
    case 'hand':
      return `Hand #${e.handNo} · ${who} has the button`;
    case 'sb':
      return `${who} posts the small blind, ${amt}`;
    case 'bb':
      return `${who} posts the big blind, ${amt}`;
    case 'fold':
      return `${who} folds`;
    case 'check':
      return `${who} checks`;
    case 'call':
      return `${who} calls ${amt}${allIn}`;
    case 'bet':
      return `${who} bets ${amt}${allIn}`;
    case 'raise':
      return `${who} raises to ${amt}${allIn}`;
    case 'return':
      return `${amt} uncalled, back to ${who}`;
    case 'board':
      return e.run === 2 ? `Second board: ${cards}` : `${STREETS[e.street ?? ''] ?? 'Board'}: ${cards}`;
    case 'show':
      return `${who} shows ${cards}${e.hand ? ` · ${e.hand}` : ''}${e.hand2 ? ` / ${e.hand2}` : ''}`;
    case 'win': {
      const names = e.names?.length ? e.names : [who];
      const verb = names.length > 1 ? 'split' : 'wins';
      return `${board}${names.join(' and ')} ${verb} ${amt}${e.hand ? ` · ${e.hand}` : ''}`;
    }
    case 'walk':
      return `Everyone folded to ${who}`;
    case 'flip':
      return `${who} shows ${cards}`;
    case 'rabbit':
      return e.name ? `${e.name} asked to see what would have come: ${cards}` : `Would have come: ${cards}`;
    case 'decide':
      return 'Everyone’s all-in: run it twice?';
    case 'vote':
      return `${who} ${e.twice ? 'wants to run it twice' : 'says run it once'}`;
    case 'twice':
      return 'Running it twice';
    case 'once':
      return 'Running it once';
    case 'settings': {
      const what = describeChanges(e.changes ?? {}, currency);
      return what ? `${who} set ${what}${e.later ? ', from the next hand' : ''}` : '';
    }
    case 'paused':
      return `${who} paused the game`;
    case 'resumed':
      return `${who} restarted the game`;
    case 'host':
      return `${who} is now the host`;
    case 'timeout':
      return `${who} ran out of time`;
    case 'extend':
      return `${who} takes another minute`;
    case 'clock':
      return `${e.by || 'The host'} calls the clock on ${who}`;
    case 'sit':
      return `${who} sits down with ${amt}`;
    case 'rejoin':
      return `${who} is back, on another device`;
    case 'rebuy':
      return `${who} buys in for another ${amt}`;
    case 'leave':
      return `${who} leaves with ${amt}`;
    case 'sitout':
      return `${who} sits out`;
    case 'back':
      return `${who} is back`;
    case 'ending':
      return `${who} is ending the game after this hand`;
    case 'continuing':
      return `${who} is keeping the game going`;
    case 'void':
      return 'The hand was called off and everyone got their chips back';
    case 'closed':
      return 'Game over: everyone has been paid out';
    default:
      return '';
  }
}

/** What each seat last did this betting round, for the label under their name. */
export function lastActions(log: PokerEvent[], handNo: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of log) {
    if (e.handNo !== handNo) continue;
    if (e.k === 'board') {
      out.clear();
      continue;
    }
    if (e.seat === undefined) continue;
    const label =
      e.k === 'fold' ? 'Fold'
      : e.k === 'check' ? 'Check'
      : e.k === 'call' ? (e.allIn ? 'All-in' : 'Call')
      : e.k === 'bet' ? (e.allIn ? 'All-in' : 'Bet')
      : e.k === 'raise' ? (e.allIn ? 'All-in' : 'Raise')
      : e.k === 'timeout' ? 'Timed out'
      : null;
    if (label) out.set(e.seat, label);
  }
  return out;
}
