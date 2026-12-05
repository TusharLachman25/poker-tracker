import { describe, expect, it } from 'vitest';
import { TOKEN, boardBox, footprint, tableLayout, type Rect, type TableLayout } from '../poker/layout';

const overlap = (a: Rect, b: Rect) => {
  const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
  const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
  return w > 0.01 && h > 0.01;
};
const box = (p: { x: number; y: number }, w: number, h: number): Rect => ({ l: p.x - w / 2, r: p.x + w / 2, t: p.y - h / 2, b: p.y + h / 2 });

/** Everything that may never sit on the board: each player, their chips, the buttons. */
function onTheBoard(l: TableLayout, mine: boolean): string[] {
  const board = boardBox(l);
  const hits: string[] = [];
  l.seats.forEach((_, k) => {
    if (footprint(l, k, !(mine && k === 0)).some((r) => overlap(r, board))) hits.push(`seat ${k}`);
    if (overlap(box(l.bets[k], TOKEN.bet.w, TOKEN.bet.h), board)) hits.push(`bet ${k}`);
    if (overlap(box(l.dealer[k], TOKEN.dealer, TOKEN.dealer), board)) hits.push(`dealer ${k}`);
    if (overlap(box(l.blinds[k], TOKEN.blind, TOKEN.blind), board)) hits.push(`blind ${k}`);
  });
  return hits;
}

/** Table areas from the smallest phone to a laptop, as the screen gives them. */
const AREAS: [number, number][] = [
  [308, 352], [308, 405], [348, 424], [348, 477], [348, 583], [363, 451],
  [378, 614], [378, 667], [400, 685], [548, 490], [548, 794],
];

describe('table layout', () => {
  it('never puts anyone, or their chips or buttons, on the board', () => {
    const bad: string[] = [];
    for (const [w, h] of AREAS) {
      for (let n = 2; n <= 9; n++) {
        for (const mine of [true, false]) {
          const l = tableLayout(w, h, n, { mine, roomy: h > 450 });
          const hits = onTheBoard(l, mine);
          if (hits.length) bad.push(`${w}x${h}, ${n} seats${mine ? '' : ' (watching)'}: ${hits.join(', ')}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('keeps everyone on the table area', () => {
    for (const [w, h] of AREAS) {
      for (let n = 2; n <= 9; n++) {
        const l = tableLayout(w, h, n, { mine: true, roomy: h > 450 });
        l.seats.forEach((_, k) => {
          for (const r of footprint(l, k, k !== 0)) {
            expect(r.l).toBeGreaterThanOrEqual(0);
            expect(r.t).toBeGreaterThanOrEqual(0);
            expect(r.r).toBeLessThanOrEqual(w);
            expect(r.b).toBeLessThanOrEqual(h);
          }
        });
      }
    }
  });

  it('keeps players off each other wherever there is room', () => {
    // A phone of today, or anything bigger: nobody overlaps at all.
    for (const [w, h] of AREAS.filter(([, h]) => h >= 450)) {
      for (let n = 2; n <= 9; n++) {
        expect(tableLayout(w, h, n, { mine: true, roomy: true }).crowding, `${w}x${h}, ${n} seats`).toBeLessThanOrEqual(120);
      }
    }
  });

  it('seats this phone at the bottom and the rest clockwise from it, the same both sides', () => {
    const l = tableLayout(378, 614, 6, { mine: true, roomy: true });
    expect(l.seats[0].x).toBeCloseTo(189, 0);
    expect(l.seats[0].y).toBeGreaterThan(Math.max(...l.seats.slice(1).map((p) => p.y)));
    // Clockwise on screen from the bottom: up the left side, over the top, down the right.
    const angles = l.seats.map((p) => {
      const a = Math.atan2(p.y - 307, p.x - 189) - Math.PI / 2;
      return (a + 4 * Math.PI) % (2 * Math.PI);
    });
    for (let k = 1; k < 6; k++) expect(angles[k]).toBeGreaterThan(angles[k - 1]);
    // A mirror image left and right.
    for (let k = 1; k < 6; k++) {
      expect(l.seats[k].x).toBeCloseTo(378 - l.seats[6 - k].x, 0);
      expect(l.seats[k].y).toBeCloseTo(l.seats[6 - k].y, 0);
    }
  });

  it('lets players sit level with the board only where there is room beside it', () => {
    const level = (l: TableLayout) => {
      const board = boardBox(l);
      return l.seats.filter((p) => p.y > board.t && p.y < board.b).length;
    };
    // A phone is too narrow: the players either side sit above or below it.
    expect(level(tableLayout(378, 614, 6, { mine: true, roomy: true }))).toBe(0);
    expect(level(tableLayout(348, 424, 8, { mine: true, roomy: false }))).toBe(0);
    // A laptop's table is wide enough for them beside it.
    expect(level(tableLayout(548, 490, 8, { mine: true, roomy: true }))).toBe(2);
  });

  it('chooses card sizes by the screen, and smaller only when the table is crowded', () => {
    expect(tableLayout(378, 614, 6, { mine: true, roomy: true }).sizes).toEqual({ board: 42, seatCard: 28, seat: 86 });
    expect(tableLayout(348, 424, 6, { mine: true, roomy: false }).sizes).toEqual({ board: 36, seatCard: 24, seat: 86 });
    expect(tableLayout(548, 794, 9, { mine: true, roomy: true }).sizes).toEqual({ board: 48, seatCard: 28, seat: 96 });
    // Nine players on the smallest phone: everything comes down a size.
    const tiny = tableLayout(308, 352, 9, { mine: true, roomy: false }).sizes;
    expect(tiny.board).toBeLessThan(36);
    expect(tiny.seat).toBeLessThan(86);
  });

  it('puts the pot under the board, and deals from the middle of it', () => {
    const l = tableLayout(378, 614, 6, { mine: true, roomy: true });
    const board = boardBox(l);
    expect(l.pot.y).toBeGreaterThan(board.b);
    expect(l.deck.y).toBeGreaterThan(board.t);
    expect(l.deck.y).toBeLessThan(board.b);
    expect(l.pot.x).toBe(189);
    expect(l.center.width).toBeGreaterThan(board.r - board.l);
  });

  it('keeps chips and buttons near their own player', () => {
    for (const [w, h] of [[378, 614], [548, 490]] as const) {
      const l = tableLayout(w, h, 6, { mine: true, roomy: true });
      l.seats.forEach((p, k) => {
        // Nearer this player than any other.
        for (const spot of [l.bets[k], l.dealer[k], l.blinds[k]]) {
          const mineD = Math.hypot(spot.x - p.x, spot.y - p.y);
          const others = l.seats.filter((_, j) => j !== k).map((q) => Math.hypot(spot.x - q.x, spot.y - q.y));
          expect(mineD, `${w}x${h} seat ${k}`).toBeLessThan(Math.min(...others));
        }
      });
    }
  });
});
