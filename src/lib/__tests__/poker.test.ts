import { describe, expect, it } from 'vitest';
import { describeChanges, describeEvent, lastActions } from '../poker/log';
import {
  blindsLabel,
  chipStep,
  onlineSessionId,
  parseStakes,
  raisePresets,
  recordDelay,
  sessionFromTable,
  stakesText,
} from '../poker/record';
import { cardText, rankLabel, suitOf } from '../poker/cards';
import { mergeLedgers } from '../merge';
import { useStore } from '../store';
import type { PokerEvent } from '../poker/types';

describe('stakes', () => {
  it('reads the group stakes setting as blinds in cents', () => {
    expect(parseStakes('0.05/0.10')).toEqual({ small: 5, big: 10 });
    expect(parseStakes('1/2')).toEqual({ small: 100, big: 200 });
    expect(parseStakes('$0.25 / $0.50')).toEqual({ small: 25, big: 50 });
  });

  it('falls back to 5/10 rather than guessing at something unreadable', () => {
    expect(parseStakes('')).toEqual({ small: 5, big: 10 });
    expect(parseStakes('$20 rebuy')).toEqual({ small: 5, big: 10 });
    expect(parseStakes('0.10/0.05')).toEqual({ small: 5, big: 10 });
  });

  it('writes blinds back the way the setting does', () => {
    expect(stakesText(5, 10)).toBe('0.05/0.10');
    expect(stakesText(25, 50)).toBe('0.25/0.50');
    expect(stakesText(100, 200)).toBe('1/2');
    expect(stakesText(50, 100)).toBe('0.50/1');
  });

  it('reads and writes a single blind as one amount', () => {
    expect(parseStakes('0.10')).toEqual({ small: 0, big: 10 });
    expect(parseStakes('$1')).toEqual({ small: 0, big: 100 });
    expect(stakesText(0, 10)).toBe('0.10');
    expect(stakesText(0, 200)).toBe('2');
  });

  it('labels blinds for the table header', () => {
    expect(blindsLabel({ smallBlind: 5, bigBlind: 10 }, 'USD')).toBe('$0.05/$0.10');
    expect(blindsLabel({ smallBlind: 0, bigBlind: 10 }, 'USD')).toBe('$0.10 blind');
  });

  it('sizes bets in small blinds, or half-blinds with a single blind', () => {
    expect(chipStep({ smallBlind: 5, bigBlind: 10 })).toBe(5);
    expect(chipStep({ smallBlind: 0, bigBlind: 10 })).toBe(5);
    expect(chipStep({ smallBlind: 0, bigBlind: 1 })).toBe(1);
  });
});

describe('cards', () => {
  it('reads the integer encoding the database deals', () => {
    expect(rankLabel(0)).toBe('2');
    expect(suitOf(0)).toBe('clubs');
    expect(rankLabel(51)).toBe('A');
    expect(suitOf(51)).toBe('spades');
    expect(rankLabel(33)).toBe('10');
    expect(suitOf(33)).toBe('diamonds');
    expect(cardText(51)).toBe('A♠︎');
  });
});

describe('turning a finished table into a session', () => {
  const start = new Date(2026, 10, 28, 20, 0).getTime();
  const table = {
    id: 'abc',
    name: 'Main table',
    smallBlind: 5,
    bigBlind: 10,
    createdAt: start - 60_000,
    startedAt: start,
    closedAt: start + 95 * 60_000,
    handNo: 42,
    entries: [
      { playerId: 'ana', name: 'Ana', boughtIn: 2000, cashedOut: 3150 },
      { playerId: 'ben', name: 'Ben', boughtIn: 1000, cashedOut: 0 },
      { playerId: 'cy', name: 'Cy', boughtIn: 1000, cashedOut: 850 },
      { playerId: 'dee', name: 'Dee', boughtIn: 0, cashedOut: 0 },
    ],
  };

  it('records every result, the stakes, the length and where it was played', () => {
    const s = sessionFromTable(table)!;
    expect(s.id).toBe(onlineSessionId('abc'));
    expect(s.date).toBe('2026-11-28');
    expect(s.location).toBe('Online');
    expect(s.gameType).toBe('nlh');
    expect(s.stakes).toBe('0.05/0.10');
    expect(s.durationMins).toBe(95);
    expect(s.notes).toContain('42 hands');
    expect(s.entries).toEqual([
      { playerId: 'ana', buyIn: 2000, cashOut: 3150 },
      { playerId: 'ben', buyIn: 1000, cashOut: 0 },
      { playerId: 'cy', buyIn: 1000, cashOut: 850 },
    ]);
    // A table can't make money: the night balances.
    expect(s.entries.reduce((sum, e) => sum + e.cashOut - e.buyIn, 0)).toBe(0);
  });

  it('records nothing for a game still going, or one where no cards were dealt', () => {
    expect(sessionFromTable({ ...table, closedAt: null })).toBeNull();
    expect(sessionFromTable({ ...table, handNo: 0 })).toBeNull();
  });

  it('has one player record straight away and the rest hold back', () => {
    expect(recordDelay(table, 'ana')).toBe(0);
    for (const who of ['ben', 'cy', 'someone-watching', '']) {
      const wait = recordDelay(table, who);
      expect(wait).toBeGreaterThanOrEqual(15_000);
      expect(wait).toBeLessThan(20_000);
    }
  });
});

describe('raise sizes', () => {
  it('offers the minimum, pot fractions rounded to the small blind, and all-in', () => {
    // Under the gun at 5/10: 15 in the pot, 10 to call, so 25 after calling.
    // Half pot is 10 + 12.5 = 22.5, rounding to 25; three-quarters 28.75 to 30.
    const presets = raisePresets({ pot: 15, currentBet: 10, smallBlind: 5, bigBlind: 10 }, { toCall: 10, minRaiseTo: 20, maxRaiseTo: 1000 });
    expect(presets).toEqual([
      { label: 'Min', amount: 20 },
      { label: '½ pot', amount: 25 },
      { label: '¾ pot', amount: 30 },
      { label: 'Pot', amount: 35 },
      { label: 'All-in', amount: 1000 },
    ]);
  });

  it('sizes an opening bet against the pot alone', () => {
    const presets = raisePresets({ pot: 200, currentBet: 0, smallBlind: 5, bigBlind: 10 }, { toCall: 0, minRaiseTo: 10, maxRaiseTo: 5000 });
    expect(presets.map((p) => [p.label, p.amount])).toEqual([
      ['Min', 10], ['½ pot', 100], ['¾ pot', 150], ['Pot', 200], ['All-in', 5000],
    ]);
  });

  it('never offers more than you have, and calls a size that is everything all-in', () => {
    const presets = raisePresets({ pot: 15, currentBet: 10, smallBlind: 5, bigBlind: 10 }, { toCall: 10, minRaiseTo: 20, maxRaiseTo: 30 });
    // Three-quarters (30) is everything they have; pot (35) is more.
    expect(presets).toEqual([
      { label: 'Min', amount: 20 },
      { label: '½ pot', amount: 25 },
      { label: 'All-in', amount: 30 },
    ]);
  });
});

describe('the hand history', () => {
  const ev = (e: Partial<PokerEvent>): PokerEvent => ({ id: 1, handNo: 3, at: 0, k: 'check', ...e });

  it('reads like someone describing the hand', () => {
    expect(describeEvent(ev({ k: 'raise', name: 'Ana', amount: 500, allIn: true }), 'AUD')).toMatch(/^Ana raises to .*5, all-in$/);
    expect(describeEvent(ev({ k: 'win', names: ['Ana', 'Ben'], amount: 25, hand: 'Royal flush' }), 'AUD')).toMatch(
      /^Ana and Ben split .*0\.25 · Royal flush$/,
    );
    expect(describeEvent(ev({ k: 'board', street: 'flop', cards: [51, 33, 20] }), 'AUD')).toBe(
      'Flop: A♠︎ 10♦︎ 7♣︎',
    );
    expect(describeEvent(ev({ k: 'hand', name: 'Cy' }), 'AUD')).toBe('Hand #3 · Cy has the button');
    expect(describeEvent(ev({ k: 'something-new' }), 'AUD')).toBe('');
  });

  it('tells the story of running it twice', () => {
    expect(describeEvent(ev({ k: 'decide' }), 'USD')).toBe('Everyone’s all-in: run it twice?');
    expect(describeEvent(ev({ k: 'vote', name: 'Ben', twice: true }), 'USD')).toBe('Ben wants to run it twice');
    expect(describeEvent(ev({ k: 'vote', name: 'Cy', twice: false }), 'USD')).toBe('Cy says run it once');
    expect(describeEvent(ev({ k: 'board', street: 'river', run: 2, cards: [51, 33, 20, 0, 4] }), 'USD')).toMatch(/^Second board: A♠/);
    expect(describeEvent(ev({ k: 'win', names: ['Ana'], amount: 1000, hand: 'Pair of aces', run: 1 }), 'USD')).toBe(
      'Board 1: Ana wins $10 · Pair of aces',
    );
    expect(describeEvent(ev({ k: 'walk', name: 'Ben' }), 'USD')).toBe('Everyone folded to Ben');
  });

  it('tells the story of the clock', () => {
    expect(describeEvent(ev({ k: 'extend', seat: 1, name: 'Ben' }), 'USD')).toBe('Ben takes another minute');
    expect(describeEvent(ev({ k: 'clock', seat: 1, name: 'Ben', by: 'Ana' }), 'USD')).toBe('Ana calls the clock on Ben');
    expect(describeEvent(ev({ k: 'clock', seat: 1, name: 'Ben', by: null }), 'USD')).toBe('The host calls the clock on Ben');
    expect(describeChanges({ turnSeconds: 0 }, 'USD')).toBe('no time limit');
    expect(describeChanges({ turnSeconds: 45 }, 'USD')).toBe('45s to act');
  });

  it('says when someone turns their cards over after the hand', () => {
    expect(describeEvent(ev({ k: 'flip', seat: 1, name: 'Ben', cards: [51, 47] }), 'USD')).toBe(
      'Ben shows A♠︎ K♠︎',
    );
    // Showing isn't a move, so it doesn't change the label under their name.
    expect([...lastActions([ev({ k: 'fold', seat: 1 }), ev({ id: 2, k: 'flip', seat: 1, cards: [51, 47] })], 3)]).toEqual([
      [1, 'Fold'],
    ]);
  });

  it('says what would have come, and who asked', () => {
    expect(describeEvent(ev({ k: 'rabbit', name: null, cards: [51, 47] }), 'USD')).toBe('Would have come: A♠︎ K♠︎');
    expect(describeEvent(ev({ k: 'rabbit', name: 'Ben', cards: [51] }), 'USD')).toBe('Ben asked to see what would have come: A♠︎');
    expect(describeChanges({ rabbitHunt: 'always' }, 'USD')).toBe('the rest of the board to show after a fold');
    expect(describeChanges({ rabbitHunt: 'ask' }, 'USD')).toBe('the rest of the board to show after a fold, when asked');
    expect(describeChanges({ rabbitHunt: 'never' }, 'USD')).toBe('the rest of the board to stay hidden after a fold');
  });

  it('says what the host changed, and when it starts', () => {
    expect(describeChanges({ smallBlind: 0, bigBlind: 20, turnSeconds: 45 }, 'USD')).toBe(
      'no small blind (a single blind), the big blind to $0.20 and 45s to act',
    );
    expect(describeChanges({ anyRaise: true }, 'USD')).toBe('raises of any size');
    expect(describeChanges({ autoDeal: false }, 'USD')).toBe('the host dealing each hand');
    expect(
      describeEvent(ev({ k: 'settings', name: 'Ana', changes: { bigBlind: 20, buyIn: 2000 }, later: true }), 'USD'),
    ).toBe('Ana set the big blind to $0.20 and the buy-in to $20, from the next hand');
    expect(describeEvent(ev({ k: 'host', name: 'Ben' }), 'USD')).toBe('Ben is now the host');
    expect(describeEvent(ev({ k: 'paused', name: 'Ana' }), 'USD')).toBe('Ana paused the game');
  });

  it('labels each seat with what it did this betting round only', () => {
    const log = [
      ev({ id: 1, k: 'call', seat: 0 }),
      ev({ id: 2, k: 'raise', seat: 1 }),
      ev({ id: 3, k: 'board', street: 'flop' }),
      ev({ id: 4, k: 'check', seat: 1 }),
      ev({ id: 5, k: 'bet', seat: 2, allIn: true }),
      ev({ id: 6, k: 'fold', seat: 0, handNo: 2 }),
    ];
    expect([...lastActions(log, 3)]).toEqual([
      [1, 'Check'],
      [2, 'All-in'],
    ]);
  });
});

describe('recording an online game in the ledger', () => {
  const session = sessionFromTable({
    id: 'table-1',
    name: 'Main table',
    smallBlind: 5,
    bigBlind: 10,
    createdAt: 1,
    startedAt: 1,
    closedAt: 60_001,
    handNo: 3,
    entries: [
      { playerId: 'x', name: 'X', boughtIn: 1000, cashedOut: 1200 },
      { playerId: 'y', name: 'Y', boughtIn: 1000, cashedOut: 800 },
    ],
  })!;

  it('adds it once, with an entry in the activity log', () => {
    const before = useStore.getState().ledger.activity.length;
    expect(useStore.getState().recordOnlineGame(session)).toBe(true);
    expect(useStore.getState().recordOnlineGame(session)).toBe(false);
    const { ledger } = useStore.getState();
    expect(ledger.sessions.filter((s) => s.id === session.id)).toHaveLength(1);
    expect(ledger.activity.length).toBe(before + 1);
    expect(ledger.activity[ledger.activity.length - 1]).toMatchObject({
      action: 'session.create',
      detail: 'Recorded from the online table',
    });
  });

  it('does not bring back a game someone deleted from Sessions', () => {
    useStore.getState().deleteSession(session.id);
    expect(useStore.getState().recordOnlineGame(session)).toBe(false);
    expect(useStore.getState().ledger.sessions.find((s) => s.id === session.id)?.deleted).toBe(true);
  });

  it('is dated by when the game ended, whichever phone files it, and whenever', () => {
    expect(session.updatedAt).toBe(60_001);
    const later = sessionFromTable({ ...table2, id: 'table-dated' })!;
    expect(useStore.getState().recordOnlineGame(later)).toBe(true);
    expect(useStore.getState().ledger.sessions.find((s) => s.id === later.id)?.updatedAt).toBe(table2.closedAt);
  });
});

/** A second finished game, for deleting. */
const table2 = {
  id: 'table-2',
  name: 'Friday game',
  smallBlind: 5,
  bigBlind: 10,
  createdAt: 1_000,
  startedAt: 1_000,
  closedAt: 7_201_000,
  handNo: 30,
  entries: [
    { playerId: 'x', name: 'X', boughtIn: 1000, cashedOut: 1500 },
    { playerId: 'y', name: 'Y', boughtIn: 1000, cashedOut: 500 },
  ],
};

describe('deleting a finished online game', () => {
  it('takes a filed game out of the books, and says so in the activity log', () => {
    const game = sessionFromTable({ ...table2, id: 'del-1' })!;
    useStore.getState().recordOnlineGame(game);
    useStore.getState().deleteOnlineGame(game);
    const { ledger } = useStore.getState();
    const gone = ledger.sessions.find((s) => s.id === game.id)!;
    expect(gone.deleted).toBe(true);
    expect(gone.updatedAt).toBeGreaterThan(game.updatedAt);
    expect(ledger.activity[ledger.activity.length - 1]).toMatchObject({
      action: 'session.delete',
      detail: 'Deleted from the Play tab, with the game',
    });
  });

  it('marks a game nobody has filed yet as deleted, so it never is', () => {
    const game = sessionFromTable({ ...table2, id: 'del-2' })!;
    expect(useStore.getState().ledger.sessions.some((s) => s.id === game.id)).toBe(false);
    useStore.getState().deleteOnlineGame(game);
    expect(useStore.getState().ledger.sessions.find((s) => s.id === game.id)?.deleted).toBe(true);
    expect(useStore.getState().recordOnlineGame(game)).toBe(false);
  });

  it('stays deleted when a phone that was behind files the game late', () => {
    const game = sessionFromTable({ ...table2, id: 'del-3' })!;
    useStore.getState().deleteOnlineGame(game);
    const mine = useStore.getState().ledger;
    // Another phone never heard of the deletion and files the game now.
    const theirs = { ...mine, sessions: [...mine.sessions.filter((s) => s.id !== game.id), { ...game }] };
    for (const merged of [mergeLedgers(mine, theirs), mergeLedgers(theirs, mine)]) {
      expect(merged.sessions.find((s) => s.id === game.id)?.deleted).toBe(true);
    }
  });

  it('does nothing to a game already deleted', () => {
    const game = sessionFromTable({ ...table2, id: 'del-4' })!;
    useStore.getState().deleteOnlineGame(game);
    const before = useStore.getState().ledger;
    useStore.getState().deleteOnlineGame(game);
    expect(useStore.getState().ledger).toBe(before);
  });
});
