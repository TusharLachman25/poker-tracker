/**
 * Does anything at the table cover the board? Seats every chair at tables of
 * 2 to 9, plays a hand to the river (with a bet out) and then to a showdown,
 * and at each point opens the table on phones and screens of many sizes and
 * measures: no player, bet, dealer button or blind marker may sit on top of
 * a board card, and the result lines under the board must stay clear of the
 * players too.
 *
 *   npm run build && npm run e2e:layout
 *
 * Runs on the real schema in an in-memory Postgres, the same way as
 * poker-e2e.mjs. SHOTS=dir saves a screenshot of every layout checked.
 */
import { PGlite } from '@electric-sql/pglite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';
import { WebSocketServer } from 'ws';

const SHIM_PORT = 54322;
const APP_PORT = 4175;
const SHIM = `http://localhost:${SHIM_PORT}`;
const BASE = `http://localhost:${APP_PORT}`;
const GROUP = 'e2e-layout';
const SECRET = 'password1';
const SHOTS = process.env.SHOTS ?? '';
const ONLY = process.env.SEATS ? process.env.SEATS.split(',').map(Number) : null;

const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH to your Chrome executable.');
  process.exit(1);
}
if (!existsSync('dist/index.html')) {
  console.error('No build found. Run `npm run build` first.');
  process.exit(1);
}

/** Phones from small to large, a tablet and a laptop. */
const SCREENS = [
  { name: 'small phone', width: 320, height: 568 },
  { name: 'short phone', width: 360, height: 640 },
  { name: 'android', width: 360, height: 760 },
  { name: 'iphone se', width: 375, height: 667 },
  { name: 'iphone', width: 390, height: 844 },
  { name: 'big android', width: 412, height: 915 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'laptop', width: 1280, height: 720 },
];

// --- The database and a stand-in for Supabase --------------------------------

const db = new PGlite();
await db.exec('create role anon; create role authenticated;');
await db.exec(readFileSync('supabase/schema.sql', 'utf8'));

async function rpc(fn, args) {
  const names = Object.keys(args);
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
  const values = names.map((n) => (args[n] !== null && typeof args[n] === 'object' ? JSON.stringify(args[n]) : args[n]));
  const { rows } = await db.query(sql, values);
  return rows[0].r;
}

// Names as long as people really use, so the plates are as wide as they get.
const NAMES = ['Siddhesh', 'Ana', 'Benjamin', 'Cy', 'Testing', 'Priyanka', 'Jo', 'Maximilian', 'Kev'];
const players = NAMES.map((name, i) => ({ id: `p-${i}`, name, color: '#4ade80', updatedAt: 1 }));
const ledger = {
  players,
  sessions: [],
  payments: [],
  activity: [],
  settings: { currency: 'AUD', groupName: 'Layout', defaultBuyIn: 1000, defaultStakes: '0.05/0.10', updatedAt: 1 },
};
await rpc('ledger_create', { p_id: GROUP, p_secret: SECRET, p_data: ledger });

const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  const m = req.url?.match(/^\/rest\/v1\/rpc\/([a-z_]+)/);
  if (req.method !== 'POST' || !m) return void res.writeHead(404).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    const result = await rpc(m[1], body ? JSON.parse(body) : {});
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result ?? null));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'P0001', message: e.message }));
  }
});
// Realtime: answer joins so the app settles; nothing needs relaying here.
const wss = new WebSocketServer({ server, path: '/realtime/v1/websocket' });
wss.on('connection', (ws) => {
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const [joinRef, ref, topic] = JSON.parse(data.toString());
    ws.send(JSON.stringify([joinRef ?? null, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
  });
});
await new Promise((r) => server.listen(SHIM_PORT, r));
const app = await preview({ preview: { port: APP_PORT, strictPort: true }, logLevel: 'error' });

// --- Tables -------------------------------------------------------------------

const base = { p_group: GROUP, p_secret: SECRET };

/** A full table of n, one hand dealt, with nobody's clock running. */
async function fullTable(n) {
  const { id } = await rpc('poker_create', {
    ...base,
    p_settings: {
      name: 'Main table', smallBlind: 5, bigBlind: 10, buyIn: 1000, maxSeats: n,
      turnSeconds: 0, anyRaise: false, runTwice: false, autoDeal: true, dealDelay: 60, rabbitHunt: 'always',
    },
    p_player_id: players[0].id,
    p_name: players[0].name,
  });
  const tokens = [];
  for (let s = 0; s < n; s++) {
    const r = await rpc('poker_sit', { ...base, p_table: id, p_seat: s, p_player_id: players[s].id, p_name: players[s].name });
    tokens.push(r.token);
  }
  await db.query(`update poker_tables set next_hand_at = now() - interval '1 second' where id = $1`, [id]);
  await rpc('poker_view', { ...base, p_table: id, p_token: null, p_known: null });
  return { id, tokens };
}

async function table(id) {
  return rpc('poker_view', { ...base, p_table: id, p_token: null, p_known: null });
}

/** Check or call round the table until `until` says stop. */
async function play({ id, tokens }, until) {
  for (let i = 0; i < 200; i++) {
    const v = await table(id);
    if (until(v)) return v;
    if (v.toAct === null) throw new Error(`stuck in ${v.phase}`);
    const me = (await rpc('poker_view', { ...base, p_table: id, p_token: tokens[v.toAct], p_known: null })).me;
    await rpc('poker_act', {
      ...base, p_table: id, p_token: tokens[v.toAct], p_hand: v.handNo,
      p_action: me.toCall > 0 ? 'call' : 'check', p_amount: me.toCall > 0 ? me.toCall : null,
    });
  }
  throw new Error('the hand never got there');
}

// --- Looking at it --------------------------------------------------------------

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const context = await browser.createBrowserContext();
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

/** Open table `id` as the player in seat `seat` (who sits at the bottom). */
async function open(id, token, seat, screen) {
  await page.setViewport({ width: screen.width, height: screen.height, isMobile: screen.width < 600, hasTouch: screen.width < 600 });
  await page.goto(`${BASE}/#/play/${id}`, { waitUntil: 'load' });
  await page.evaluate(
    (cfg, me, data, seats) => {
      localStorage.clear();
      localStorage.setItem('poker-tracker/sync/v1', JSON.stringify(cfg));
      localStorage.setItem('poker-tracker/whoami/v1', me);
      localStorage.setItem('poker-tracker/ledger/v1', JSON.stringify(data));
      localStorage.setItem('poker-tracker/poker-seats/v1', JSON.stringify(seats));
      // Motion off: everything is where it ends up straight away.
      localStorage.setItem('poker-tracker/poker-sound/v1', 'off');
    },
    { url: SHIM, anonKey: 'layout-anon-key', ledgerId: GROUP, secret: SECRET },
    players[seat].id,
    ledger,
    { [`${GROUP}:${id}`]: { token, at: Date.now() } },
  );
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  // The app reads storage once, as it loads.
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.pk-board', { timeout: 10_000 });
  await new Promise((r) => setTimeout(r, 700));
}

/** Everything that overlaps a board card, or the result lines. */
function measure() {
  return page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const overlap = (a, b) => {
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return w > 0.5 && h > 0.5 ? Math.round(w) + 'x' + Math.round(h) : null;
    };
    const area = box(document.querySelector('.pk-area'));
    const board = [...document.querySelectorAll('.pk-board .pc')].map(box);
    const lines = [...document.querySelectorAll('.pk-status .pk-result, .pk-status .pk-next, .pk-status .pk-turnline, .pk-pot')]
      .map((el) => {
        // The text itself, not the full width of its line.
        const r = document.createRange();
        r.selectNodeContents(el);
        return r.getBoundingClientRect();
      })
      .filter((r) => r.width > 0);
    const things = [];
    document.querySelectorAll('.pk-seat:not(.pk-seat-empty)').forEach((seat) => {
      const name = seat.querySelector('.pk-name')?.textContent ?? '?';
      seat.querySelectorAll('.pk-seat-cards .pc, .pk-plate, .pk-tag').forEach((el) =>
        things.push({ what: `${name} ${el.classList.contains('pc') ? 'cards' : el.classList.contains('pk-tag') ? 'tag' : 'plate'}`, r: box(el) }),
      );
    });
    document.querySelectorAll('.pk-seat-empty .pk-empty').forEach((el) => things.push({ what: 'empty seat', r: box(el) }));
    document.querySelectorAll('.pk-bet').forEach((el) => things.push({ what: `bet ${el.textContent}`, r: box(el) }));
    document.querySelectorAll('.pk-dealer, .pk-blind').forEach((el) => things.push({ what: el.getAttribute('aria-label'), r: box(el) }));

    const hits = [];
    board.forEach((c, i) => {
      for (const t of things) {
        const o = overlap(c, t.r);
        if (o) hits.push(`board card ${i + 1} under ${t.what} (${o})`);
      }
    });
    lines.forEach((l) => {
      for (const t of things) {
        if (t.what.startsWith('empty') || t.what.startsWith('bet')) continue;
        const o = overlap(l, t.r);
        if (o) hits.push(`result line under ${t.what} (${o})`);
      }
    });
    // Nothing that matters may hang off the table area.
    for (const t of things) {
      if (t.r.left < area.left - 1 || t.r.right > area.right + 1 || t.r.top < area.top - 1 || t.r.bottom > area.bottom + 1) {
        hits.push(`${t.what} off the table`);
      }
    }
    // Players on top of each other, or chips and buttons on a player: not a
    // failure (a small phone with a full table can't always help it), but
    // worth seeing.
    const tight = [];
    const owner = (t) => t.what.split(' ')[0];
    const people = things.filter((t) => /cards|plate|tag/.test(t.what));
    const tokens = things.filter((t) => !/cards|plate|tag|empty/.test(t.what));
    people.forEach((p, i) => {
      for (const q of people.slice(i + 1)) {
        const o = owner(p) !== owner(q) && overlap(p.r, q.r);
        if (o) tight.push(`${p.what} on ${q.what} (${o})`);
      }
      for (const t of tokens) {
        const o = overlap(p.r, t.r);
        if (o) tight.push(`${t.what} on ${p.what} (${o})`);
      }
    });
    return { hits, tight, cardW: Math.round(board[0]?.width ?? 0), boardCards: board.length, area: `${Math.round(area.width)}x${Math.round(area.height)}` };
  });
}

let failures = 0;
let checked = 0;
let tightCount = 0;

async function look(label, id, tokens, seat) {
  for (const screen of SCREENS) {
    await open(id, tokens[seat], seat, screen);
    const m = await measure();
    checked++;
    const tag = `${label} · ${screen.name} ${screen.width}x${screen.height} (table ${m.area}, cards ${m.cardW}px)`;
    if (m.hits.length > 0) {
      failures++;
      console.log(`FAIL  ${tag}\n        ${m.hits.join('\n        ')}`);
    } else {
      console.log(`ok    ${tag}`);
    }
    if (m.tight.length > 0) {
      tightCount++;
      console.log(`      tight: ${m.tight.join('; ')}`);
    }
    if (SHOTS) {
      const file = `${label.replace(/[^a-z0-9]+/gi, '-')}-${screen.width}x${screen.height}.png`;
      await page.screenshot({ path: join(SHOTS, file) });
    }
  }
}

try {
  for (const n of ONLY ?? [2, 3, 4, 5, 6, 7, 8, 9]) {
    const t = await fullTable(n);
    // On the river, someone has bet and the next player is thinking.
    await play(t, (v) => v.phase === 'river');
    const v = await table(t.id);
    const bettor = v.toAct;
    const me = (await rpc('poker_view', { ...base, p_table: t.id, p_token: t.tokens[bettor], p_known: null })).me;
    await rpc('poker_act', {
      ...base, p_table: t.id, p_token: t.tokens[bettor], p_hand: v.handNo, p_action: 'raise', p_amount: me.minRaiseTo,
    });
    // Seen from a seat that isn't the one thinking, so the lined-up moves show.
    const watcher = ((await table(t.id)).toAct + 1) % n;
    await look(`${n} seats, river bet`, t.id, t.tokens, watcher);
    // Everyone calls: a showdown, every hand face up, the result under the board.
    await play(t, (x) => x.phase === 'showdown');
    await look(`${n} seats, showdown`, t.id, t.tokens, 0);
    // The next hand, everyone folds on the flop: the rest of the board turns
    // over, faded, with a line more under it saying so.
    await db.query(`update poker_tables set next_hand_at = now() - interval '1 second' where id = $1`, [t.id]);
    await play(t, (x) => x.phase === 'flop');
    for (let i = 0; i < 20; i++) {
      const x = await table(t.id);
      if (x.phase === 'showdown') break;
      await rpc('poker_act', { ...base, p_table: t.id, p_token: t.tokens[x.toAct], p_hand: x.handNo, p_action: 'fold', p_amount: null });
    }
    await look(`${n} seats, folded`, t.id, t.tokens, 0);
  }
} catch (e) {
  failures++;
  console.log(`FAIL  threw: ${e.stack ?? e.message}`);
} finally {
  await browser.close();
  await new Promise((r) => app.httpServer.close(r));
  wss.close();
  server.close();
}

if (errors.length) console.log('page errors:', [...new Set(errors)].slice(0, 5));
console.log(failures === 0 ? `\nNothing covers the board (${checked} layouts).` : `\n${failures} of ${checked} layouts have something on the board.`);
if (tightCount > 0) console.log(`${tightCount} of ${checked} layouts have players, chips or buttons touching each other.`);
process.exit(failures === 0 ? 0 : 1);
