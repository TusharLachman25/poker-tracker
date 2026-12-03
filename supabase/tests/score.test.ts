import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { cards, freshDb } from './harness';

/**
 * The hand ranking decides who wins every pot, so it is checked two ways:
 * against hands with a known answer, and against a second, deliberately
 * naive evaluator (try every five of the seven cards) on thousands of random
 * deals. The two are written differently, so a mistake would have to be made
 * twice, the same way, to slip through.
 */

let db: PGlite;
beforeAll(async () => {
  db = await freshDb();
});

async function scores(hands: number[][]): Promise<number[]> {
  const { rows } = await db.query<{ s: number }>(
    `select poker.score(array(select jsonb_array_elements_text(h)::int)) as s
       from jsonb_array_elements($1::jsonb) with ordinality as x(h, i)
      order by i`,
    [JSON.stringify(hands)],
  );
  return rows.map((r) => r.s);
}

async function describeHand(codes: string): Promise<string> {
  const { rows } = await db.query<{ d: string }>(
    'select poker.describe(poker.score($1::int[])) as d',
    [cards(codes)],
  );
  return rows[0].d;
}

// --- The naive reference -----------------------------------------------------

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

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

function best(seven: number[]): number[] {
  let top: number[] = [];
  for (let a = 0; a < seven.length; a++)
    for (let b = a + 1; b < seven.length; b++) {
      const five = seven.filter((_, i) => i !== a && i !== b);
      const v = eval5(five);
      if (compare(v, top) > 0) top = v;
    }
  return top;
}

/** Deterministic, so a failure can be replayed. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deal(random: () => number, n: number): number[] {
  const deck = Array.from({ length: 52 }, (_, i) => i);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck.slice(0, n);
}

// --- Tests -------------------------------------------------------------------

describe('hand ranking', () => {
  it('names every category the way a player would', async () => {
    expect(await describeHand('As Ks Qs Js Ts 2c 3d')).toBe('Royal flush');
    expect(await describeHand('9h 8h 7h 6h 5h Ac Ad')).toBe('Straight flush, nine high');
    expect(await describeHand('Ad 2d 3d 4d 5d Kc Kh')).toBe('Straight flush, five high');
    expect(await describeHand('Kc Kd Kh Ks 2c 3d 4h')).toBe('Four of a kind, kings');
    expect(await describeHand('Tc Td Th 4s 4h 2c 3d')).toBe('Full house, tens full of fours');
    expect(await describeHand('6c 6d 6h 9s 9h')).toBe('Full house, sixes full of nines');
    expect(await describeHand('Ah 9h 7h 4h 2h Kc Qd')).toBe('Flush, ace high');
    expect(await describeHand('Tc 9d 8h 7s 6c 2d 2h')).toBe('Straight, ten high');
    expect(await describeHand('Ac 2d 3h 4s 5c Kd Qh')).toBe('Straight, five high');
    expect(await describeHand('Qc Qd Qh 8s 5c 3d 2h')).toBe('Three of a kind, queens');
    expect(await describeHand('Jc Jd 7h 7s Ac 3d 2h')).toBe('Two pair, jacks and sevens');
    expect(await describeHand('8c 8d Ah Ks 5c 3d 2h')).toBe('Pair of eights');
    expect(await describeHand('Ac Jd 9h 7s 5c 3d 2h')).toBe('Ace high');
  });

  it('settles the classic close calls', async () => {
    const [
      wheel, sixHigh,
      quadsAceKicker, quadsKingKicker,
      fullTripsOverTrips, fullLower,
      flushSix, flushFive,
      twoPairThreePairs, twoPairLowKicker,
      straightSixRun, straightFiveRun,
    ] = await scores([
      cards('Ac 2d 3h 4s 5c 9d Jh'),       // straight, five high
      cards('2c 3d 4h 5s 6c 9d Jh'),       // straight, six high
      cards('9c 9d 9h 9s Ac 2d 3h'),       // quads, ace kicker
      cards('9c 9d 9h 9s Kc 2d 3h'),       // quads, king kicker
      cards('Kc Kd Kh 7c 7d 7h 2s'),       // two trips: kings full of sevens
      cards('Kc Kd Kh 6c 6d 2h 3s'),       // kings full of sixes
      cards('Ah Kh 9h 7h 4h 3h 2c'),       // six hearts: best five is A K 9 7 4
      cards('Ah Kh 9h 7h 3h 2h 2c'),       // A K 9 7 3
      cards('Ac Ad Kc Kd Qc Qd 2h'),       // three pairs: A A K K, queen kicker
      cards('Ac Ad Kc Kd 3c 3d 2h'),       // A A K K, three kicker
      cards('2c 3d 4h 5s 6c 7d 9h'),       // six cards in a row: seven high
      cards('2c 3d 4h 5s 6c 9d Jh'),       // six high
    ]);
    expect(sixHigh).toBeGreaterThan(wheel);
    expect(quadsAceKicker).toBeGreaterThan(quadsKingKicker);
    expect(fullTripsOverTrips).toBeGreaterThan(fullLower);
    expect(flushSix).toBeGreaterThan(flushFive);
    expect(twoPairThreePairs).toBeGreaterThan(twoPairLowKicker);
    expect(straightSixRun).toBeGreaterThan(straightFiveRun);
  });

  it('ignores kickers that are not part of the best five', async () => {
    const [a, b] = await scores([
      cards('Ac Ad Ah Ks Qd 3c 2h'), // trips with K Q
      cards('Ac Ad Ah Ks Qd 4c 2h'), // same five cards play
    ]);
    expect(a).toBe(b);
  });

  it('agrees with the naive evaluator on 4,000 random seven-card hands', async () => {
    const random = rng(20261130);
    const hands = Array.from({ length: 4000 }, () => deal(random, 7));
    const sql = await scores(hands);
    const ref = hands.map(best);

    // Same category every time...
    for (let i = 0; i < hands.length; i++) {
      expect(Math.floor(sql[i] / 759375), `hand ${i}`).toBe(ref[i][0]);
    }
    // ...and the same order: sorted by the SQL score, every neighbouring pair
    // compares the same way under the reference, ties included.
    const order = hands.map((_, i) => i).sort((x, y) => sql[x] - sql[y]);
    for (let k = 1; k < order.length; k++) {
      const [x, y] = [order[k - 1], order[k]];
      expect(Math.sign(sql[y] - sql[x]), `hands ${x} and ${y}`).toBe(compare(ref[y], ref[x]));
    }
  });

  it('agrees on 2,000 random head-to-head showdowns over a shared board', async () => {
    const random = rng(7);
    const pairs: number[][] = [];
    for (let i = 0; i < 2000; i++) {
      const d = deal(random, 9);
      const board = d.slice(4);
      pairs.push([...d.slice(0, 2), ...board], [...d.slice(2, 4), ...board]);
    }
    const sql = await scores(pairs);
    for (let i = 0; i < pairs.length; i += 2) {
      expect(Math.sign(sql[i] - sql[i + 1]), `deal ${i / 2}`).toBe(compare(best(pairs[i]), best(pairs[i + 1])));
    }
  });
});
