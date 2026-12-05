/**
 * Where everything goes at the table, in pixels, from the size of the play
 * area and the number of seats.
 *
 * The board, and the pot and the lines under it, own the middle of the
 * table. The seats go round the rail, evenly spaced -- but never level with
 * the board where they would cover it: on a phone, which is narrower than a
 * board and two players side by side, the players either side of it sit
 * above or below it instead. Each player's chips, and the dealer and blind
 * buttons, then take the nearest free spot in front of them: never on the
 * board, the lines under it, a player, or each other. Where it's too tight
 * for all that, the cards get smaller until it fits.
 *
 * The table's CSS takes its card and seat sizes from here, so the sizes
 * below are the ones on screen.
 */
import type { Point } from './fx';

export interface Sizes {
  /** Width of a board card; it's 1.4 times as tall. */
  board: number;
  /** Width of a card in front of a player. */
  seatCard: number;
  /** Width of a player's name plate. */
  seat: number;
}

export interface TableLayout {
  width: number;
  height: number;
  sizes: Sizes;
  /** The felt, whose rail runs through the middle of the name plates. */
  felt: { l: number; t: number; w: number; h: number; radius: number };
  /**
   * By seat counted clockwise from the bottom (0, this phone's own): the
   * middle of each name plate, of the cards above it, of the chips in front
   * of it, and of its dealer button and blind marker when it has them.
   */
  seats: Point[];
  cards: Point[];
  bets: Point[];
  dealer: Point[];
  blinds: Point[];
  /** The middle: the board's top edge, its width, and how wide the lines under it may run. */
  center: { top: number; width: number; status: number };
  pot: Point;
  deck: Point;
  /** How much the seats overlap each other or the middle: 0 when nothing does. */
  crowding: number;
}

export interface LayoutOptions {
  /** This phone's player has the bottom seat, and their cards show below the table instead. */
  mine: boolean;
  /** The screen is tall enough for full-size cards (it's short below 700px). */
  roomy: boolean;
}

export interface Rect {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** The name plate's height (the CSS sets it to this). */
export const PLATE_H = 42;
/** Between a player's cards and their plate. */
const CARDS_GAP = 3;
/** The label under a plate: "Thinking", "Fold", what they won. */
const TAG = { gap: 3, h: 17 };
const BOARD_GAP = 4;
/** Kept clear at the edges of the table area. */
const EDGE = 3;
/** Kept clear round the board. */
const CLEAR = 6;
/** Under the board: the pot, and a line or two saying what's happening. */
const UNDER = 60;
/** How wide those lines may run when the players need the room either side. */
const NARROW = 160;
/** A bet in front of a player, with room for a few digits; the dealer button and a blind marker, with a pixel round them. */
export const TOKEN = { bet: { w: 80, h: 22 }, dealer: 22, blind: 24 };
const BET = TOKEN.bet;
const DEALER = TOKEN.dealer;
const BLIND = TOKEN.blind;
/** Seats touching by a hair is fine. */
const TOLERANCE = 120;
/** What a player overlapping the board costs, and overlapping the lines under it, against overlapping another player. */
const ON_BOARD = 1000;
const ON_LINES = 1.5;

const box = (p: Point, w: number, h: number): Rect => ({ l: p.x - w / 2, t: p.y - h / 2, r: p.x + w / 2, b: p.y + h / 2 });

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
  const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Where the player `k` seats from the bottom takes up room: plate, label, and cards (if they show there). */
export function footprint(layout: TableLayout, k: number, cards: boolean): Rect[] {
  return seatShape(layout.seats[k], layout.sizes, cards);
}

/** Where the board's five cards are. */
export function boardBox(layout: TableLayout): Rect {
  const w = 5 * layout.sizes.board + 4 * BOARD_GAP;
  return { l: layout.width / 2 - w / 2, r: layout.width / 2 + w / 2, t: layout.center.top, b: layout.center.top + layout.sizes.board * 1.4 };
}

/** A player's footprint, from the middle of their name plate: the plate and its label, and their cards above. */
function seatShape(p: Point, z: Sizes, cards: boolean): Rect[] {
  const top = p.y - PLATE_H / 2;
  const shape: Rect[] = [{ l: p.x - z.seat / 2, r: p.x + z.seat / 2, t: top, b: p.y + PLATE_H / 2 + TAG.gap + TAG.h }];
  if (cards) {
    const w = 2 * z.seatCard + 3;
    shape.push({ l: p.x - w / 2, r: p.x + w / 2, t: top - CARDS_GAP - z.seatCard * 1.4, b: top - CARDS_GAP });
  }
  return shape;
}

/**
 * The rail: a rounded rectangle (a stadium, with the corners as round as they
 * go), walked clockwise on screen from the middle of the bottom -- the way
 * the deal goes round.
 */
function railPath(cx: number, cy: number, a: number, b: number, r: number): { length: number; at(s: number): Point } {
  const L = cx - a;
  const R = cx + a;
  const T = cy - b;
  const B = cy + b;
  type Part = { len: number; at(u: number): Point };
  const line = (x0: number, y0: number, x1: number, y1: number): Part => ({
    len: Math.hypot(x1 - x0, y1 - y0),
    at: (u) => ({ x: x0 + (x1 - x0) * u, y: y0 + (y1 - y0) * u }),
  });
  // A quarter turn round (ox, oy), from `from` radians (y down: clockwise).
  const turn = (ox: number, oy: number, from: number): Part => ({
    len: (Math.PI / 2) * r,
    at: (u) => ({ x: ox + r * Math.cos(from + (Math.PI / 2) * u), y: oy + r * Math.sin(from + (Math.PI / 2) * u) }),
  });
  const parts = [
    line(cx, B, L + r, B),
    turn(L + r, B - r, Math.PI / 2),
    line(L, B - r, L, T + r),
    turn(L + r, T + r, Math.PI),
    line(L + r, T, R - r, T),
    turn(R - r, T + r, Math.PI * 1.5),
    line(R, T + r, R, B - r),
    turn(R - r, B - r, 0),
    line(R - r, B, cx, B),
  ];
  const length = parts.reduce((sum, p) => sum + p.len, 0);
  return {
    length,
    at(s) {
      let rest = ((s % length) + length) % length;
      for (const p of parts) {
        if (rest <= p.len) return p.len > 0 ? p.at(rest / p.len) : p.at(0);
        rest -= p.len;
      }
      return parts[0].at(0);
    },
  };
}

/** The sizes to try, best first: full size, then smaller cards, then narrower plates. */
function sizesFor(width: number, roomy: boolean): Sizes[] {
  const wide = width >= 470;
  const board = wide ? 48 : roomy ? 42 : 36;
  const seatCard = roomy ? 28 : 24;
  const seat = wide ? 96 : 86;
  const out: Sizes[] = [];
  for (let b = board; b >= 36; b -= 3) out.push({ board: b, seatCard, seat });
  out.push({ board: 36, seatCard: 24, seat: seat - 10 });
  out.push({ board: 33, seatCard: 24, seat: seat - 10 });
  out.push({ board: 30, seatCard: 24, seat: seat - 16 });
  return out;
}

/**
 * One way to fit the table: these sizes, the lines under the board this
 * wide, and the rail this round (1 a stadium, less a rounded rectangle, with
 * more room along the top and bottom for a crowded table).
 */
interface Fit {
  sizes: Sizes;
  status: number;
  round: number;
}

/** Best first: for each set of sizes, narrower lines under the board and then a squarer rail before smaller cards. */
function fitsFor(width: number, roomy: boolean): Fit[] {
  return sizesFor(width, roomy).flatMap((sizes) => {
    const full = 5 * sizes.board + 4 * BOARD_GAP + 2 * CLEAR;
    const narrow = Math.min(full, NARROW);
    return [
      { sizes, status: full, round: 1 },
      { sizes, status: narrow, round: 1 },
      { sizes, status: narrow, round: 0.55 },
    ];
  });
}

export function tableLayout(width: number, height: number, seats: number, opts: LayoutOptions): TableLayout {
  const n = Math.max(1, seats);
  let best: Seating | null = null;
  for (const fit of fitsFor(width, opts.roomy)) {
    const s = seating(width, height, n, opts.mine, fit);
    if (!best || s.crowding < best.crowding) best = s;
    if (s.crowding <= TOLERANCE) break;
  }
  return furnish(best!, width, height, opts.mine);
}

interface Seating {
  sizes: Sizes;
  felt: TableLayout['felt'];
  seats: Point[];
  /** The board, which nobody sits on, and the lines under it, which they sit beside if they must. */
  keep: Rect[];
  top: number;
  status: number;
  crowding: number;
}

/** The seats round the rail, kept off the middle, for one way of fitting the table. */
function seating(W: number, H: number, n: number, mine: boolean, fit: Fit): Seating {
  const z = fit.sizes;
  const above = PLATE_H / 2 + CARDS_GAP + z.seatCard * 1.4;
  const below = PLATE_H / 2 + TAG.gap + TAG.h;
  // The rail, through the middle of the plates, with every seat on the table area.
  const L = z.seat / 2 + EDGE;
  const R = W - z.seat / 2 - EDGE;
  const T = above + EDGE;
  const B = H - below - EDGE;
  const a = Math.max(1, (R - L) / 2);
  const b = Math.max(1, (B - T) / 2);
  const radius = Math.min(a, b) * fit.round;
  const rail = railPath((L + R) / 2, (T + B) / 2, a, b, radius);

  // The middle: the board and what goes under it, halfway between the
  // label of the player at the top and the player at the bottom.
  const bw = 5 * z.board + 4 * BOARD_GAP;
  const bh = z.board * 1.4;
  const hi = T + below;
  const lo = B - (mine ? PLATE_H / 2 : above);
  const top = hi + Math.max(0, (lo - hi - bh - UNDER - 2 * CLEAR) / 2) + CLEAR;
  const keep: Rect[] = [
    { l: W / 2 - bw / 2 - CLEAR, r: W / 2 + bw / 2 + CLEAR, t: top - CLEAR, b: top + bh + CLEAR },
    { l: W / 2 - fit.status / 2, r: W / 2 + fit.status / 2, t: top + bh, b: top + bh + UNDER + CLEAR },
  ];
  const [board, under] = keep;

  // What a player costs where they sit: on the board, never; on the lines
  // under it, at a pinch (they're mostly shorter than the room kept for
  // them); and on each other, as little as can be.
  const shapeAt = (k: number, s: number) => seatShape(rail.at(s), z, !(mine && k === 0));
  const onMiddle = (shape: Rect[]) =>
    shape.reduce((sum, q) => sum + ON_BOARD * overlap(q, board) + ON_LINES * overlap(q, under), 0);
  const between = (x: Rect[], y: Rect[]) => x.reduce((sum, q) => sum + y.reduce((s2, r) => s2 + overlap(q, r), 0), 0);

  /** Evenly spaced along the stretches of rail where a player is clear of `blocks`; the bottom seat at the bottom. */
  const spread = (blocks: Rect[]): number[] => {
    const steps = Math.max(n * 8, Math.round(rail.length / 2));
    const ds = rail.length / steps;
    const open = Array.from({ length: steps }, (_, i) =>
      seatShape(rail.at(i * ds), z, true).every((q) => blocks.every((r) => overlap(q, r) === 0)),
    );
    const free = open.filter(Boolean).length * ds;
    // Nowhere clear at all: round the rail as it comes.
    const even = Array.from({ length: n }, (_, k) => (k * rail.length) / n);
    if (free <= ds * n) return even;
    // The left half, clockwise from the bottom (one that would land right
    // at the edge of a gap goes on past it, above the board), and the right
    // half its mirror image, so the table is the same both sides.
    const half = Math.floor((n - 1) / 2);
    const at = [...even];
    let k = 1;
    let run = 0;
    for (let i = 0; i < steps && k <= half; i++) {
      if (!open[i]) continue;
      while (k <= half && (k * free) / n + 0.5 < run + ds) {
        at[k] = i * ds + (k * free) / n + 0.5 - run;
        k++;
      }
      run += ds;
    }
    for (let j = 1; j <= half; j++) at[n - j] = rail.length - at[j];
    return at;
  };

  /**
   * Where it's tight, players slide along the rail -- never past each other
   * -- while it makes them overlap less: each in turn, by smaller and
   * smaller steps.
   */
  const settle = (start: number[]): { at: number[]; cost: number } => {
    const at = [...start];
    const shapes = at.map((s, k) => shapeAt(k, s));
    const costOf = (k: number, shape: Rect[]) => {
      let c = onMiddle(shape);
      for (let j = 0; j < n; j++) if (j !== k) c += between(shape, shapes[j]);
      return c;
    };
    for (const step of [24, 12, 6, 3]) {
      for (let round = 0; round < 24; round++) {
        let moved = false;
        for (let k = 1; k < n; k++) {
          const here = costOf(k, shapes[k]);
          if (here === 0) continue;
          for (const d of [-step, step]) {
            const to = at[k] + d;
            const lo = at[k - 1] + 4;
            const hi = (k + 1 < n ? at[k + 1] : rail.length) - 4;
            if (to <= lo || to >= hi) continue;
            const shape = shapeAt(k, to);
            if (costOf(k, shape) < here - 0.5) {
              at[k] = to;
              shapes[k] = shape;
              moved = true;
              break;
            }
          }
        }
        if (!moved) break;
      }
    }
    let cost = 0;
    for (let k = 0; k < n; k++) {
      cost += onMiddle(shapes[k]);
      for (let j = k + 1; j < n; j++) cost += between(shapes[k], shapes[j]);
    }
    return { at, cost };
  };

  // Clear of everything in the middle if there's room for that; if not,
  // clear of the board, sitting beside the lines under it where needed.
  const clear = settle(spread(keep));
  const tight = clear.cost === 0 ? clear : settle(spread([board]));
  const best = tight.cost < clear.cost ? tight : clear;
  const at = best.at.map((s) => rail.at(s));
  const crowding = best.cost;

  return {
    sizes: z,
    felt: { l: L, t: T, w: 2 * a, h: 2 * b, radius },
    seats: at,
    keep,
    top,
    status: fit.status,
    crowding: Math.round(crowding),
  };
}

interface Wall {
  r: Rect;
  /** How much worse it is to land on this than on something else. */
  weight: number;
}

/**
 * Places to try for something in front of a player, nearest first: `t` in
 * towards the middle of the table and `u` across, where `across` is what a
 * step across costs against a step in.
 */
function offsets(across: number, minIn: number): { t: number; u: number }[] {
  const out: { t: number; u: number; cost: number }[] = [];
  for (let t = minIn; t <= 160; t += 4) {
    for (let u = -100; u <= 100; u += 4) out.push({ t, u, cost: t + across * Math.abs(u) });
  }
  return out.sort((x, y) => x.cost - y.cost);
}

/** Chips straight in front of their player; the buttons close by. */
const BET_TRIES = offsets(1.3, 0);
const BUTTON_TRIES = offsets(1.1, 10);

/** Is `p` on the felt, at least `inset` in from the rail? */
function onFelt(p: Point, felt: TableLayout['felt'], inset: number): boolean {
  const a = felt.w / 2 - inset;
  const b = felt.h / 2 - inset;
  const r = Math.max(0, felt.radius - inset);
  if (a <= 0 || b <= 0) return false;
  const dx = Math.max(0, Math.abs(p.x - (felt.l + felt.w / 2)) - (a - r));
  const dy = Math.max(0, Math.abs(p.y - (felt.t + felt.h / 2)) - (b - r));
  return dx * dx + dy * dy <= r * r;
}

/**
 * The nearest spot in front of `from` (facing `toward`) that's clear and on
 * the felt; or clear and off it; or failing those, the least in the way.
 */
function place(
  w: number,
  h: number,
  from: Point,
  toward: Point,
  tries: { t: number; u: number }[],
  walls: Wall[],
  felt: TableLayout['felt'],
  W: number,
  H: number,
): Point {
  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  let offFelt: Point | null = null;
  let best: Point = from;
  let least = Infinity;
  for (const { t, u } of tries) {
    const p = { x: from.x + ux * t + uy * u, y: from.y + uy * t - ux * u };
    const r = box(p, w, h);
    if (r.l < EDGE || r.t < EDGE || r.r > W - EDGE || r.b > H - EDGE) continue;
    let clash = 0;
    for (const wall of walls) clash += overlap(r, wall.r) * wall.weight;
    if (clash === 0) {
      if (onFelt(p, felt, h / 2 + 2)) return p;
      offFelt ??= p;
    } else if (clash < least) {
      least = clash;
      best = p;
    }
  }
  return offFelt ?? best;
}

/** Everything else, round the seats: the chips, the buttons, the middle. */
function furnish(s: Seating, W: number, H: number, mine: boolean): TableLayout {
  const z = s.sizes;
  const bh = z.board * 1.4;
  const bw = 5 * z.board + 4 * BOARD_GAP;
  const middle = { x: W / 2, y: (s.keep[0].t + s.keep[1].b) / 2 };
  const grow = (r: Rect, by: number): Rect => ({ l: r.l - by, t: r.t - by, r: r.r + by, b: r.b + by });
  const walls: Wall[] = s.keep.map((r) => ({ r, weight: 1000 }));
  s.seats.forEach((p, i) => {
    for (const q of seatShape(p, z, !(mine && i === 0))) walls.push({ r: grow(q, 2), weight: 20 });
  });
  const put = (w: number, h: number, tries: { t: number; u: number }[]) =>
    s.seats.map((p) => {
      const at = place(w, h, p, middle, tries, walls, s.felt, W, H);
      walls.push({ r: grow(box(at, w, h), 1), weight: 4 });
      return at;
    });
  const bets = put(BET.w, BET.h, BET_TRIES);
  const dealer = put(DEALER, DEALER, BUTTON_TRIES);
  const blinds = put(BLIND, BLIND, BUTTON_TRIES);

  return {
    width: W,
    height: H,
    sizes: z,
    felt: s.felt,
    seats: s.seats,
    cards: s.seats.map((p) => ({ x: p.x, y: p.y - PLATE_H / 2 - CARDS_GAP - (z.seatCard * 1.4) / 2 })),
    bets,
    dealer,
    blinds,
    center: { top: s.top, width: bw + 2 * CLEAR, status: s.status },
    pot: { x: W / 2, y: s.top + bh + 18 },
    deck: { x: W / 2, y: s.top + bh / 2 },
    crowding: s.crowding,
  };
}
