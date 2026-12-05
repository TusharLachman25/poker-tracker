/**
 * End-to-end test of online play: three people, three phones, real hands.
 *
 *   npm run build && npm run e2e:poker
 *
 * Runs everything itself:
 *  - the real supabase/schema.sql in an in-memory Postgres (PGlite),
 *  - a stand-in for Supabase on http://localhost:54321 that answers the same
 *    RPC calls supabase-js makes and relays Realtime broadcasts the way
 *    Supabase Realtime does,
 *  - the production build on http://localhost:4174,
 *  - three separate browser profiles, so each player has their own storage,
 *    their own seat token, and sees only their own cards.
 *
 * They sit down, play hands through the real buttons (a showdown, a raise
 * everyone folds to, an all-in), one leaves, the game is ended, and the
 * result must land in Sessions exactly once with the books balanced.
 *
 * Needs a local Chrome (set CHROME_PATH if it isn't found). SHOTS=dir saves
 * screenshots of each stage there.
 */
import { PGlite } from '@electric-sql/pglite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';
import { WebSocketServer } from 'ws';

const SHIM_PORT = 54321;
const APP_PORT = 4174;
const SHIM = `http://localhost:${SHIM_PORT}`;
const BASE = `http://localhost:${APP_PORT}`;
const GROUP = 'e2e-poker-night';
const SECRET = 'password1';
const SHOTS = process.env.SHOTS ?? '';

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

let failures = 0;
function check(label, actual, expected) {
  const ok = Object.is(actual, expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n        expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, fn, timeout = 20_000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}

// --- The database ------------------------------------------------------------

const db = new PGlite();
await db.exec('create role anon; create role authenticated;');
await db.exec(readFileSync('supabase/schema.sql', 'utf8'));

/** While set, the server behaves like a group that hasn't run the new schema yet. */
let pokerMissing = false;

async function rpc(fn, args) {
  if (!/^[a-z_]+$/.test(fn)) throw Object.assign(new Error('bad function'), { code: 'PGRST202' });
  if (pokerMissing && fn.startsWith('poker_')) {
    throw Object.assign(new Error(`Could not find the function public.${fn} in the schema cache`), { code: 'PGRST202' });
  }
  const names = Object.keys(args);
  if (!names.every((n) => /^p_[a-z_]+$/.test(n))) throw new Error('bad argument name');
  const { rows: exists } = await db.query(
    `select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`,
    [fn],
  );
  if (exists.length === 0) {
    throw Object.assign(new Error(`Could not find the function public.${fn} in the schema cache`), { code: 'PGRST202' });
  }
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
  const values = names.map((n) => (args[n] !== null && typeof args[n] === 'object' ? JSON.stringify(args[n]) : args[n]));
  const { rows } = await db.query(sql, values);
  return rows[0].r;
}

const COLORS = { ana: '#4ade80', ben: '#60a5fa', cy: '#f472b6' };
const players = ['Ana', 'Ben', 'Cy'].map((name) => ({
  id: `p-${name.toLowerCase()}`,
  name,
  color: COLORS[name.toLowerCase()],
  updatedAt: 1,
}));
const ledger = {
  players,
  sessions: [],
  payments: [],
  activity: [],
  settings: { currency: 'AUD', groupName: 'E2E Night', defaultBuyIn: 1000, defaultStakes: '0.05/0.10', updatedAt: 1 },
};
await rpc('ledger_create', { p_id: GROUP, p_secret: SECRET, p_data: ledger });

// --- A stand-in for Supabase ---------------------------------------------------

let rpcCalls = 0;
let broadcasts = 0;
let joins = 0;

const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  const m = req.url?.match(/^\/rest\/v1\/rpc\/([a-z_]+)/);
  if (req.method !== 'POST' || !m) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  rpcCalls++;
  try {
    const result = await rpc(m[1], body ? JSON.parse(body) : {});
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result ?? null));
  } catch (e) {
    const code = e.code ?? 'P0001';
    res
      .writeHead(code === 'PGRST202' ? 404 : 400, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ code, message: e.message, details: null, hint: null }));
  }
});

/** Supabase Realtime, as far as broadcast goes: join, heartbeat, relay. */
const wss = new WebSocketServer({ server, path: '/realtime/v1/websocket' });
const joined = new Map();
wss.on('connection', (ws) => {
  joined.set(ws, new Set());
  const reply = (joinRef, ref, topic, response = {}) =>
    ws.send(JSON.stringify([joinRef ?? null, ref, topic, 'phx_reply', { status: 'ok', response }]));

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      // A broadcast pushed by a client: kind 3, then lengths, then fields.
      const buf = Buffer.from(data);
      if (buf[0] !== 3) return;
      const [joinRefLen, refLen, topicLen, eventLen, metaLen, encoding] = buf.subarray(1, 7);
      let o = 7;
      const take = (n) => buf.subarray(o, (o += n));
      const joinRef = take(joinRefLen).toString();
      const ref = take(refLen).toString();
      const topic = take(topicLen);
      const event = take(eventLen);
      const meta = take(metaLen);
      const payload = buf.subarray(o);
      if (ref) reply(joinRef || null, ref, topic.toString());
      // Out to everyone else on the topic: kind 4.
      const out = Buffer.concat([
        Buffer.from([4, topic.length, event.length, meta.length, encoding]),
        topic,
        event,
        meta,
        payload,
      ]);
      for (const [other, topics] of joined) {
        if (other !== ws && topics.has(topic.toString())) other.send(out);
      }
      broadcasts++;
      return;
    }
    const [joinRef, ref, topic, event] = JSON.parse(data.toString());
    if (event === 'phx_join') {
      joined.get(ws).add(topic);
      joins++;
      reply(joinRef, ref, topic, { postgres_changes: [] });
    } else if (event === 'phx_leave') {
      joined.get(ws).delete(topic);
      reply(joinRef, ref, topic);
    } else {
      reply(joinRef, ref, topic);
    }
  });
  ws.on('close', () => joined.delete(ws));
});

await new Promise((r) => server.listen(SHIM_PORT, r));
const app = await preview({ preview: { port: APP_PORT, strictPort: true }, logLevel: 'error' });

// --- Three phones ----------------------------------------------------------------

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const people = [];
for (const p of players) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(BASE, { waitUntil: 'load' });
  await page.evaluate(
    (cfg, me, data) => {
      localStorage.clear();
      localStorage.setItem('poker-tracker/sync/v1', JSON.stringify(cfg));
      localStorage.setItem('poker-tracker/whoami/v1', me);
      localStorage.setItem('poker-tracker/ledger/v1', JSON.stringify(data));
    },
    { url: SHIM, anonKey: 'e2e-anon-key', ledgerId: GROUP, secret: SECRET },
    p.id,
    ledger,
  );
  // The app reads storage once, on load; moving to another #/route doesn't reload it.
  await page.reload({ waitUntil: 'load' });
  people.push({ ...p, page, errors });
}
const [ana, ben, cy] = people;

async function shot(person, name) {
  if (!SHOTS) return;
  await sleep(350); // let sheets and cards finish animating in
  await person.page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** Click the first button or link under `root` whose text contains `text`. */
async function click(person, text, root = 'body') {
  const handle = await waitFor(`"${text}" for ${person.name}`, async () => {
    const h = await person.page.evaluateHandle(
      (sel, t) =>
        [...document.querySelectorAll(`${sel} button, ${sel} a`)].find(
          (el) => el.textContent?.includes(t) && !el.disabled,
        ) ?? null,
      root,
      text,
    );
    return h.asElement() ?? null;
  });
  await handle.click();
  await sleep(250);
}

const view = (person) =>
  person.page.evaluate(() => {
    const q = (s) => [...document.querySelectorAll(s)];
    const sub = document.querySelector('.pk-sub')?.textContent ?? '';
    return {
      hand: Number(sub.match(/Hand #(\d+)/)?.[1] ?? 0),
      myTurn: Boolean(document.querySelector('.pk-hero-turn')),
      heroFaces: q('.pk-hero .pc').filter((c) => !c.classList.contains('pc-back') && !c.classList.contains('pc-slot')).length,
      boardCards: q('.pk-board .pc').filter((c) => !c.classList.contains('pc-slot')).length,
      seatBacks: q('.pk-seat .pc-back').length,
      seatFaces: q('.pk-seat .pc').filter((c) => !c.classList.contains('pc-back')).length,
      status: document.querySelector('.pk-status')?.textContent ?? '',
      actions: q('.pk-actions button').map((b) => b.textContent?.trim() ?? ''),
      over: document.querySelector('.empty h3')?.textContent ?? '',
    };
  });

async function serverTable(id) {
  const { rows } = await db.query('select * from poker_tables where id = $1', [id]);
  return rows[0];
}
async function conservation(id) {
  const { rows } = await db.query(
    `select (select coalesce(sum(bought_in), 0) from poker_entries where table_id = $1)::int as bought,
            ((select coalesce(sum(cashed_out), 0) from poker_entries where table_id = $1)
           + (select coalesce(sum(stack + hand_bet), 0) from poker_seats where table_id = $1))::int as accounted`,
    [id],
  );
  return rows[0];
}

try {
  // --- Before the group's database has been updated -------------------------------
  // The app can reach phones before whoever runs Supabase has re-run the
  // schema. The Play tab has to say what to do, not fall over.
  pokerMissing = true;
  await ana.page.goto(`${BASE}/#/play`, { waitUntil: 'load' });
  await waitFor('the setup message', () =>
    ana.page.evaluate(() => document.body.textContent?.includes('supabase/schema.sql again')),
  );
  check('without the new schema, Play explains the one-time setup', true, true);
  check(
    'and offers no way to start a table until then',
    await ana.page.$$eval('button', (els) => els.some((b) => b.textContent?.includes('Start a table'))),
    false,
  );
  await shot(ana, '00-needs-setup');
  ana.errors.length = 0; // the 404s above were the point
  pokerMissing = false;
  await ana.page.reload({ waitUntil: 'load' });

  const sheetText = (p) => p.page.$eval('.sheet', (el) => el.textContent?.replace(/\s+/g, ' ') ?? '');
  const openMenu = async (p) => {
    await p.page.click('.pk-head button[aria-label="Table menu"]');
    await waitFor(`${p.name}'s menu`, () => p.page.$('.sheet'));
    await sleep(250);
  };

  // --- Ana opens a table, and hosts it --------------------------------------------
  await ana.page.goto(`${BASE}/#/play`, { waitUntil: 'load' });
  await waitFor('the lobby', () => ana.page.$('button.btn-primary'));
  await sleep(600);
  check('the lobby says no tables are open', (await ana.page.content()).includes('No tables open right now'), true);
  await shot(ana, '01-lobby-empty');

  await click(ana, 'Start a table');
  const defaults = await ana.page.$$eval('.sheet input.input-money', (els) => els.map((e) => e.value));
  check('the new table starts from the group stakes and buy-in', defaults.join('|'), '0.05|0.10|10');
  check('and seats the group without a ring of empty chairs', await ana.page.$eval('.sheet select[aria-label="Seats"]', (el) => el.value), '6');
  check(
    'with running it twice allowed',
    await ana.page.$eval('.sheet [aria-label="Run it twice"] [aria-checked="true"]', (el) => el.textContent),
    'Allowed',
  );
  // A short pause between hands keeps the test quick.
  await ana.page.select('.sheet select[aria-label="Seconds between hands"]', '3');
  await shot(ana, '02-start-table');
  await click(ana, 'Start table', '.sheet');
  await waitFor('the table screen', () => ana.page.evaluate(() => location.hash.startsWith('#/play/')));
  const tableId = await ana.page.evaluate(() => location.hash.split('/').pop());
  await waitFor('empty seats', () => ana.page.$('button.pk-empty'));
  check('whoever opens a table hosts it', await ana.page.$eval('.pk-head', (el) => el.textContent?.includes('Host')), true);

  // --- Everyone sits down -----------------------------------------------------------
  await click(ana, 'Sit', '.pk-area');
  await waitFor('Ana seated', async () => (await ana.page.$('.pk-hero')) !== null);
  for (const p of [ben, cy]) {
    await p.page.goto(`${BASE}/#/play`, { waitUntil: 'load' });
    await click(p, 'Main table');
    await waitFor(`${p.name} at the table`, () => p.page.$('button.pk-empty'));
    await click(p, 'Sit', '.pk-area');
    await waitFor(`${p.name} seated`, async () => (await p.page.$('.pk-hero')) !== null);
  }
  check('three people are seated', (await db.query('select count(*)::int as n from poker_seats where table_id = $1', [tableId])).rows[0].n, 3);

  // --- Hand 1: everyone checks it down -------------------------------------------
  await waitFor('the first deal', async () => (await view(ana)).hand === 1);
  await sleep(500);
  const first = await Promise.all(people.map(view));
  check('each phone shows its own two cards', first.map((v) => v.heroFaces).join(','), '2,2,2');
  check("and only the backs of everyone else's", first.map((v) => v.seatBacks).join(','), '4,4,4');
  check('nobody sees a face-up card at another seat', first.map((v) => v.seatFaces).join(','), '0,0,0');
  check('exactly one phone has the turn', first.filter((v) => v.myTurn).length, 1);
  const holes = await Promise.all(
    people.map((p) => p.page.$$eval('.pk-hero .pc', (els) => els.map((e) => e.getAttribute('aria-label')).join(' & '))),
  );
  check('and the three hands are all different', new Set(holes).size, 3);
  await shot(people[first.findIndex((v) => v.myTurn)], '03-your-turn');
  await shot(people[first.findIndex((v) => !v.myTurn)], '04-waiting');

  // --- Whose turn it is, and the blinds, on every phone ----------------------------
  const s1 = await serverTable(tableId);
  const seatName = async (seat) =>
    (await db.query('select name from poker_seats where table_id = $1 and seat = $2', [tableId, seat])).rows[0].name;
  const actorName = await seatName(s1.to_act);
  const lines = await Promise.all(people.map(async (p) => (await view(p)).status));
  check(
    'every phone says whose turn it is',
    lines.every((line, i) => line.startsWith(first[i].myTurn ? 'Your turn' : `${actorName}’s turn`)),
    true,
  );
  const blindMarks = await Promise.all(
    people.map((p) => p.page.$$eval('[aria-label="Small blind"], [aria-label="Big blind"]', (els) => els.map((e) => e.textContent).sort().join())),
  );
  check('the blinds are marked on every phone', blindMarks.join(' / '), 'BB,SB / BB,SB / BB,SB');
  check('by who posted them', s1.sb_seat !== null && s1.bb_seat !== null && s1.sb_seat !== s1.bb_seat, true);

  // --- Another minute ---------------------------------------------------------------
  const thinker = people[first.findIndex((v) => v.myTurn)];
  await click(thinker, '+1 min', '.pk-hero');
  await waitFor('another minute on the clock', async () => {
    const t = await serverTable(tableId);
    return new Date(t.deadline).getTime() - new Date(s1.deadline).getTime() >= 59_000;
  });
  check('the player thinking can take another minute', true, true);
  const onlooker = people.find((p) => p !== thinker);
  await waitFor('the extra minute on another phone', async () => /’s turn · 1:\d\d/.test((await view(onlooker)).status));
  check('and everyone sees it on the clock', true, true);

  /** Take one turn for whoever has it. Returns false when nobody is to act. */
  async function takeTurn(policy) {
    for (const p of people) {
      const v = await view(p);
      if (!v.myTurn || (await p.page.$('.pk-vote'))) continue;
      await policy(p, v);
      await sleep(350);
      return true;
    }
    return false;
  }
  const checkOrCall = async (p, v) => {
    const label = v.actions.find((a) => a.startsWith('Check')) ?? v.actions.find((a) => a.startsWith('Call') || a.startsWith('All-in'));
    await click(p, label, '.pk-actions');
  };

  // The big blind, waiting with nothing to call, lines up a check. When the
  // action reaches them the server checks for them: no tap needed.
  const pre = await waitFor('the line-up buttons', async () => {
    for (const p of people) {
      const labels = await p.page.$$eval('.pk-pre-opt', (els) => els.map((e) => e.textContent?.trim()));
      if (labels.includes('Check')) return { p, labels };
    }
    return null;
  });
  check('while waiting, a player can line up a move', pre.labels.join('|'), 'Check/Fold|Check|Call any');
  // "Check" exactly -- not "Check/Fold", which contains it.
  await pre.p.page.evaluate(() =>
    [...document.querySelectorAll('.pk-pre-opt')].find((b) => b.textContent?.trim() === 'Check')?.click(),
  );
  await sleep(400);
  check(
    'and sees it lined up',
    await pre.p.page.$$eval('.pk-pre-opt[aria-pressed="true"]', (els) => els.map((e) => e.textContent?.trim()).join()),
    'Check',
  );
  await shot(pre.p, '04b-lined-up');
  const bbSeat = (await db.query(`select seat from poker_seats where table_id = $1 and player_id = $2`, [tableId, pre.p.id]))
    .rows[0].seat;

  // --- The host calls the clock -----------------------------------------------------
  // On someone else: the host takes her own turn if it's hers.
  const anaSeat = (await db.query(`select seat from poker_seats where table_id = $1 and player_id = $2`, [tableId, ana.id]))
    .rows[0].seat;
  while ((await serverTable(tableId)).to_act === anaSeat) {
    if (!(await takeTurn(checkOrCall))) await sleep(200);
  }
  const slowSeat = (await serverTable(tableId)).to_act;
  const slowId = (await db.query(`select player_id from poker_seats where table_id = $1 and seat = $2`, [tableId, slowSeat]))
    .rows[0].player_id;
  const slowPerson = people.find((p) => p.id === slowId);
  check('the clock is only offered after a minute', (await view(ana)).actions.some((a) => a.startsWith('Call the clock')), false);
  // As if they'd been thinking for a minute already.
  await db.query(
    `update poker_tables set turn_started = now() - interval '61 seconds', version = version + 1 where id = $1`,
    [tableId],
  );
  await click(ana, 'Call the clock on', '.pk-clockbar');
  const clocked = await serverTable(tableId);
  check('the host can call the clock on a slow player', clocked.clock_called, true);
  check('which leaves them 30 seconds', new Date(clocked.deadline).getTime() - Date.now() <= 31_000, true);
  await waitFor('the clock on their phone', async () => (await view(slowPerson)).status.includes('clock'));
  check('they see the clock running', true, true);
  check('and can take no more time', (await slowPerson.page.$('.pk-extend')) === null, true);
  await shot(slowPerson, '04c-clock');

  let boards = new Set();
  let sawShowdown = false;
  while ((await serverTable(tableId)).hand_no === 1 && (await serverTable(tableId)).phase !== 'showdown') {
    boards.add((await view(ana)).boardCards);
    if (!(await takeTurn(checkOrCall))) await sleep(200);
  }
  const { rows: bbActs } = await db.query(
    `select data->>'k' as k from poker_events where table_id = $1 and hand_no = 1 and (data->>'seat')::int = $2
       and data->>'k' in ('check', 'call', 'fold', 'raise', 'bet') order by id`,
    [tableId, bbSeat],
  );
  check('the lined-up check happened on its own before the flop', bbActs[0]?.k, 'check');
  await waitFor('the showdown', async () => (await view(ana)).status.includes('wins') || (await view(ana)).status.includes('split'));
  const sd = await view(ana);
  sawShowdown = sd.boardCards === 5 && sd.seatFaces >= 2;
  boards.add(sd.boardCards);
  check('the board came flop, turn, river', [...boards].sort().join(','), '0,3,4,5');
  check('the hands are turned over at showdown', sawShowdown, true);
  check('the result names the winning hand', /wins|split/.test(sd.status) && / · /.test(sd.status), true);
  await shot(ana, '05-showdown');
  check('the books balance after hand 1', JSON.stringify(Object.values(await conservation(tableId))), JSON.stringify([3000, 3000]));

  // --- Hand 2: the host changes the house rules mid-hand -------------------------
  await waitFor('hand 2', async () => (await view(ana)).hand === 2, 15_000);
  await sleep(400);
  await openMenu(ana);
  check('the host has the table settings', (await sheetText(ana)).includes('Table settings'), true);
  await click(ana, 'Table settings', '.sheet');
  await waitFor('the settings form', () => ana.page.$('.sheet form'));
  await sleep(250);
  await click(ana, 'Single blind', '.sheet [aria-label="Blinds"]');
  await click(ana, 'Any amount', '.sheet [aria-label="Raises"]');
  await click(ana, 'Host deals', '.sheet [aria-label="Next hand"]');
  await ana.page.select('.sheet select[aria-label="Time to act"]', '0');
  check(
    'a new table keeps the rest of the board hidden after a fold',
    await ana.page.$eval('.sheet [aria-label="Show the rest of the board"] [aria-checked="true"]', (el) => el.textContent),
    'Never',
  );
  await click(ana, 'When asked', '.sheet [aria-label="Show the rest of the board"]');
  check('mid-hand, the form says the blinds wait for the next hand', (await sheetText(ana)).includes('from the next hand'), true);
  await shot(ana, '06a-settings');
  await click(ana, 'Save changes', '.sheet');
  await waitFor('the settings sheet to close', async () => (await ana.page.$('.sheet')) === null);
  const changed = await serverTable(tableId);
  check(
    'the blinds and raise rule wait for the next hand',
    JSON.stringify(changed.pending),
    JSON.stringify({ buyIn: 1000, anyRaise: true, bigBlind: 10, smallBlind: 0 }),
  );
  check('while dealing passes to the host at once', changed.auto_deal, false);
  check('and showing the rest of the board on request starts at once', changed.rabbit_hunt, 'ask');
  check('the host can take the time limit away', changed.turn_seconds, 0);
  check('from whoever is thinking now, too', changed.to_act !== null && changed.deadline === null, true);
  const thinkerNow = (await db.query(`select player_id from poker_seats where table_id = $1 and seat = $2`, [tableId, changed.to_act]))
    .rows[0].player_id;
  const calm = people.find((p) => p.id === thinkerNow);
  await waitFor('no time limit on their phone', async () =>
    calm.page.evaluate(() => document.querySelector('.pk-hero')?.textContent?.includes('No time limit') ?? false),
  );
  check('their phone says to take as long as they need', (await calm.page.$('.pk-extend')) === null, true);
  await shot(calm, '06c-no-limit');

  // A pot-sized raise, and everyone folds.
  let raised = false;
  while ((await serverTable(tableId)).hand_no === 2 && (await serverTable(tableId)).phase !== 'showdown') {
    await takeTurn(async (p, v) => {
      if (!raised) {
        await click(p, v.actions.find((a) => a === 'Raise' || a === 'Bet'), '.pk-actions');
        await waitFor('the raise panel', () => p.page.$('.pk-raise'));
        await shot(p, '06-raise-panel');
        await click(p, 'Pot', '.pk-presets');
        const label = await p.page.$eval('.pk-raise .btn-primary.grow', (b) => b.textContent);
        check('the pot button sizes the raise (0.35 to go at 0.05/0.10)', /Raise to .*0\.35/.test(label ?? ''), true);
        await click(p, 'Raise to', '.pk-raise');
        raised = true;
        await sleep(400);
        const others = people.filter((x) => x !== p);
        const chips = await others[0].page.$$eval('.pk-bet', (els) => els.map((e) => e.textContent));
        check('everyone sees the raise in front of the raiser', chips.some((c) => /0\.35/.test(c ?? '')), true);
      } else {
        await click(p, 'Fold', '.pk-actions');
      }
    });
  }
  const t2 = await serverTable(tableId);
  check('everyone folding ends the hand without a showdown', t2.last_result.shown.length, 0);
  // Three-handed the button acts first: their raise to 0.35 is only called up
  // to the big blind, so 0.25 comes back and the pot is 0.10 + 0.05 + 0.10.
  check('the raiser takes the blinds, and their uncalled raise comes back', t2.last_result.pots[0].amount, 25);

  // Nobody called, so nobody saw the raiser's cards -- unless they show them.
  const winnerSeat = t2.last_result.pots[0].seats[0];
  const winnerId = (await db.query(`select player_id from poker_seats where table_id = $1 and seat = $2`, [tableId, winnerSeat]))
    .rows[0].player_id;
  const winner = people.find((p) => p.id === winnerId);
  const watcher = people.find((p) => p !== winner);
  check('no cards are face up before they choose to show', (await view(watcher)).seatFaces, 0);
  await click(winner, 'Show your cards');
  await waitFor('the shown cards on another phone', async () => (await view(watcher)).seatFaces === 2);
  check('showing turns their cards over for everyone', (await view(watcher)).seatFaces, 2);
  const showButtons = (p, text) =>
    p.page.$$eval('.pk-showbar button', (els, t) => els.filter((b) => b.textContent?.includes(t)).length, text);
  check('and the button goes once they have', await showButtons(winner, 'Show your cards'), 0);
  await shot(watcher, '06b-shown');

  // Everyone folded before the flop: the board was never dealt. Anyone at
  // the table can ask to see what would have come.
  check('the rest of the board stays face down until someone asks', (await view(watcher)).boardCards, 0);
  check(
    'everyone at the table is offered it',
    (await Promise.all(people.map((p) => showButtons(p, 'Show the rest')))).join(','),
    '1,1,1',
  );
  const before = await conservation(tableId);
  await click(watcher, 'Show the rest', '.pk-showbar');
  await waitFor('the rest of the board on every phone', async () =>
    (await Promise.all(people.map(view))).every((v) => v.boardCards === 5),
  );
  check('asking turns the whole board over, for everyone', true, true);
  check('faded, since it was never played', await winner.page.$$eval('.pk-rabbit .pc', (els) => els.length), 5);
  check('and saying so', (await view(winner)).status.includes('what would have come'), true);
  await waitFor('the button gone everywhere', async () =>
    (await Promise.all(people.map((p) => showButtons(p, 'Show the rest')))).every((n) => n === 0),
  );
  check('once shown, nobody is offered it again', true, true);
  check('it changes nobody’s chips', JSON.stringify(await conservation(tableId)), JSON.stringify(before));
  const { rows: rabbitLog } = await db.query(
    `select data from poker_events where table_id = $1 and hand_no = 2 and data->>'k' = 'rabbit'`,
    [tableId],
  );
  check('the history says who asked', rabbitLog[0]?.data.name, watcher.name);
  const boardShown = await watcher.page.$$eval('.pk-rabbit .pc', (els) => els.map((e) => e.getAttribute('aria-label')).join());
  const holesThen = (await db.query(`select hole from poker_seats where table_id = $1`, [tableId])).rows.flatMap((r) => r.hole ?? []);
  check(
    'and none of what would have come was in anyone’s hand',
    (await db.query(`select rabbit_cards from poker_tables where id = $1`, [tableId])).rows[0].rabbit_cards.some((c) => holesThen.includes(c)),
    false,
  );
  check('every phone sees the same cards', (await winner.page.$$eval('.pk-rabbit .pc', (els) => els.map((e) => e.getAttribute('aria-label')).join())), boardShown);
  await shot(watcher, '06d-the-rest');

  // --- Between hands: the host deals, and only the host can end -------------------
  await sleep(4_000); // longer than the 3s pause: nothing deals itself now
  check('no hand deals itself once the host deals', (await serverTable(tableId)).hand_no, 2);
  await waitFor('Ben waiting for the host', async () => (await view(ben)).status.includes('Waiting for Ana to deal'));
  check('everyone else is told who deals', true, true);
  await openMenu(ben);
  const benMenu = await sheetText(ben);
  check('only the host can end the game', benMenu.includes('End the game'), false);
  check('and the others are told who hosts', benMenu.includes('Ana is hosting'), true);
  check('everyone can switch the turn sound on or off', benMenu.includes('Sound on'), true);
  await click(ben, 'Sound on', '.sheet');
  check('and it switches off', (await sheetText(ben)).includes('Sound off'), true);
  check(
    'remembered on that phone',
    await ben.page.evaluate(() => localStorage.getItem('poker-tracker/poker-sound/v1')),
    'off',
  );
  await shot(ben, '07-menu-guest');
  await ben.page.keyboard.press('Escape');
  await sleep(250);

  // Cy leaves.
  await openMenu(cy);
  await click(cy, 'Leave table', '.sheet');
  await shot(cy, '07b-leave-confirm');
  await click(cy, 'Leave', '.sheet');
  await waitFor('Cy back to watching', async () => (await cy.page.$('.pk-hero')) === null);
  const cyEntry = (await db.query(`select * from poker_entries where table_id = $1 and player_id = 'p-cy'`, [tableId])).rows[0];
  check('leaving cashes out what was in front of you', cyEntry.cashed_out > 0 && cyEntry.bought_in === 1000, true);

  await waitFor('the deal button', () => ana.page.$('.pk-hostbar button'));
  await shot(ana, '07c-host-deal');
  await click(ana, 'Deal next hand', '.pk-hostbar');
  await waitFor('cards in the air', () => ana.page.$('.pk-fx .pk-fly-card'), 3_000);
  check('the cards fly round the table as they are dealt', true, true);
  await waitFor('hand 3', async () => (await view(ana)).hand === 3, 15_000);
  await sleep(500);
  const h3 = await serverTable(tableId);
  check('the new blinds start with the new hand', [h3.small_blind, h3.big_blind, h3.any_raise].join(','), '0,10,true');
  check('a single blind is the only bet in the middle', (await ana.page.$$('.pk-bet')).length, 1);

  // --- Hand 3: a 1c raise, an all-in, and it's run twice ---------------------------
  let step = 0;
  let votes = 0;
  let sawDecide = false;
  while ((await serverTable(tableId)).hand_no === 3 && (await serverTable(tableId)).phase !== 'showdown') {
    if ((await serverTable(tableId)).phase === 'decide') {
      sawDecide = true;
      for (const p of [ana, ben]) {
        if (await p.page.$('.pk-vote')) {
          if (votes === 0) {
            await shot(p, '08a-run-it-twice');
            const faces = (await view(p)).seatFaces;
            check('all-in, the hands are turned face up', faces, 2);
          }
          await click(p, 'Twice', '.pk-vote');
          votes++;
        }
      }
      await sleep(300);
      continue;
    }
    await takeTurn(async (p, v) => {
      if (step === 0) {
        // Any size goes: the smallest raise is a single cent.
        await click(p, 'Raise', '.pk-actions');
        await waitFor('the raise panel', () => p.page.$('.pk-raise'));
        const label = await p.page.$eval('.pk-raise .btn-primary.grow', (b) => b.textContent);
        check('with raises of any size, the smallest is the blind plus 1c', /Raise to .*0\.11/.test(label ?? ''), true);
        await click(p, 'Raise to', '.pk-raise');
      } else if (step === 1) {
        await click(p, v.actions.find((a) => a === 'Raise' || a === 'Bet'), '.pk-actions');
        await click(p, 'All-in', '.pk-presets');
        await click(p, 'All-in', '.pk-raise .row');
      } else {
        await checkOrCall(p, v);
      }
      step++;
    });
  }
  check('everyone all-in is asked to run it twice', sawDecide, true);
  check('and both said yes', votes, 2);
  await waitFor('both boards', async () => /Board 2/.test((await view(ana)).status), 15_000);
  const twice = await view(ana);
  check('two boards are dealt', await ana.page.$$eval('.pk-board', (els) => els.length), 2);
  check('and every pot is split between them', /Board 1/.test(twice.status) && /Board 2/.test(twice.status), true);
  check('the server agrees it ran twice', (await serverTable(tableId)).last_result.twice, true);
  await shot(ana, '08-run-twice');

  // --- The host ends it -----------------------------------------------------------------
  await openMenu(ana);
  await click(ana, 'End the game now', '.sheet');

  // --- Game over -----------------------------------------------------------------------
  await waitFor('the game to close', async () => (await serverTable(tableId)).closed_at !== null, 20_000);
  await waitFor('the game-over screen', async () => (await view(ana)).over === 'Game over', 10_000);
  check('Ben sees the game is over too', (await waitFor('Ben game over', async () => (await view(ben)).over)) , 'Game over');
  await shot(ana, '09-game-over');
  const final = await conservation(tableId);
  check('every chip is accounted for at the end', final.accounted, final.bought);

  const { rows: entries } = await db.query('select * from poker_entries where table_id = $1 order by player_id', [tableId]);
  check('the results net to zero', entries.reduce((s, e) => s + e.cashed_out - e.bought_in, 0), 0);

  // Ana has the lowest player id, so her phone records it straight away.
  const sessionId = `online-${tableId}`;
  const recorded = await waitFor('the session on Ana\'s phone', () =>
    ana.page.evaluate((id) => {
      const l = JSON.parse(localStorage.getItem('poker-tracker/ledger/v1') ?? '{}');
      return l.sessions?.find((s) => s.id === id) ?? null;
    }, sessionId),
  );
  const byPlayer = Object.fromEntries(recorded.entries.map((e) => [e.playerId, e]));
  check('the session has everyone who played', Object.keys(byPlayer).sort().join(','), 'p-ana,p-ben,p-cy');
  check(
    'with exactly the buy-ins and cash-outs from the table',
    entries.every((e) => byPlayer[e.player_id]?.buyIn === e.bought_in && byPlayer[e.player_id]?.cashOut === e.cashed_out),
    true,
  );
  check('marked as played online', recorded.location, 'Online');
  // The host switched to a single 10c blind mid-game: the session has the stakes it ended on.
  check('at the stakes the table ended on', recorded.stakes, '0.10');
  await waitFor('the Sessions link', () => ana.page.evaluate(() => document.body.textContent?.includes('See it in Sessions')));

  // The others wait, find it already synced, and leave it alone.
  await sleep(22_000);
  const { rows: stored } = await db.query(`select data from ledgers where id = upper($1)`, [GROUP]);
  const serverLedger = stored[0].data;
  check('the group ledger on the server has the session once', serverLedger.sessions.filter((s) => s.id === sessionId).length, 1);
  check(
    'and the activity log records it once',
    serverLedger.activity.filter((a) => a.detail === 'Recorded from the online table').length,
    1,
  );
  const benHas = await ben.page.evaluate((id) => {
    const l = JSON.parse(localStorage.getItem('poker-tracker/ledger/v1') ?? '{}');
    return l.sessions?.some((s) => s.id === id) ?? false;
  }, sessionId);
  check("and it reached Ben's phone through the group", benHas, true);

  await ana.page.goto(`${BASE}/#/`, { waitUntil: 'load' });
  await sleep(800);
  const standings = await ana.page.$$eval('a.lb-row .lb-name', (els) => els.map((e) => e.textContent?.trim()));
  check('the online game shows up in the standings', standings.length, 3);
  await shot(ana, '10-standings');

  // --- Deleting the game afterwards -------------------------------------------------
  await ana.page.goto(`${BASE}/#/play`, { waitUntil: 'load' });
  const bin = await waitFor('the finished game on the Play tab', () => ana.page.$('[aria-label="Delete Main table"]'));
  await bin.click();
  await waitFor('the delete sheet', () => ana.page.$('.sheet'));
  check('deleting a game asks first, saying what goes', (await sheetText(ana)).includes('off the leaderboard'), true);
  await shot(ana, '11-delete-game');
  await click(ana, 'Delete game', '.sheet');
  await waitFor('the sheet to close', async () => (await ana.page.$('.sheet')) === null);
  check(
    'the game is gone from the server, hand history and all',
    (await db.query('select count(*)::int as n from poker_events where table_id = $1', [tableId])).rows[0].n +
      (await db.query('select count(*)::int as n from poker_tables where id = $1', [tableId])).rows[0].n,
    0,
  );
  await waitFor('the Play tab without it', () => ana.page.evaluate(() => !document.body.textContent?.includes('Finished games')));
  check('and from the Play tab', true, true);
  await waitFor('the deletion in the group ledger', async () => {
    const { rows } = await db.query(`select data from ledgers where id = upper($1)`, [GROUP]);
    return rows[0].data.sessions.find((s) => s.id === sessionId)?.deleted === true;
  });
  check('and out of the group’s sessions', true, true);
  // Ben opens the app again: opening it syncs.
  await ben.page.goto(`${BASE}/#/`, { waitUntil: 'load' });
  await ben.page.reload({ waitUntil: 'load' });
  await waitFor(
    "Ben's standings without it",
    async () => (await ben.page.$$eval('a.lb-row .lb-name', (els) => els.length)) === 0,
    30_000,
  );
  check("and off the leaderboard on everyone's phone", true, true);
  await ben.page.goto(`${BASE}/#/play`, { waitUntil: 'load' });
  await sleep(1_500);
  check("and off everyone's Play tab", await ben.page.evaluate(() => !document.body.textContent?.includes('Finished games')), true);

  check('Realtime carried the nudges between phones', broadcasts > 0 && joins >= 3, true);
  for (const p of people) {
    const real = p.errors.filter((e) => !/Failed to load resource/.test(e) || !/400/.test(e));
    check(`no console errors on ${p.name}'s phone`, real.length, 0);
    if (real.length) for (const e of [...new Set(real)]) console.log('        ', e);
  }
  console.log(`\n(${rpcCalls} API calls, ${broadcasts} realtime broadcasts relayed)`);
} catch (e) {
  failures++;
  console.log('FAIL  threw:', e.message);
  for (const p of people) {
    await shot(p, `zz-failure-${p.name}`).catch(() => {});
    if (p.errors.length) console.log(`  ${p.name}'s console:`, [...new Set(p.errors)].slice(0, 5));
  }
} finally {
  await browser.close();
  await new Promise((r) => app.httpServer.close(r));
  wss.close();
  server.close();
}

console.log(failures === 0 ? '\nOnline play end-to-end test passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
