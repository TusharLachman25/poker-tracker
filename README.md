# Poker Tracker

Track who's up and who's down across your home game, and play it online when
you can't get round the same table. One codebase ships as an installable web
app (what your iPhone friends use) and as a real Android APK.

Everything works offline and lives on the device. Turn on sharing and the whole
group reads and writes one ledger, and can sit down at the same virtual table.

---

## What it does

**Standings** — everyone ranked by profit, with a cumulative-profit graph,
win/loss record, ROI and streaks, for this season, any earlier one, or all time.

**Seasons** — a fresh start at the end of a semester, without deleting
anything. **Settings → Start a new season** names the season that's ending and
the new one, and from then on the leaderboard, player stats and payments all
start again from zero. Every earlier season stays a tap away with its final
standings, and the sessions list is grouped by season.

Debts don't carry over: each season settles its own. Anything still owed when a
season ends stays with that season — listed before you start the new one, and
still there to record if someone pays up late. A payment made on the last day
of a season counts for that season even though the new one has started.
Start the new season tomorrow to keep a game played tonight in the old one, and
a season started by mistake can be taken back from its **Edit** button.

**Sessions** — log a night: who played, what they bought in for, what they
cashed out. Every player starts at your standard buy-in and **+ buy-in** adds
another bullet in one tap, so a normal night only needs the cash-outs typed in.
The editor adds it up live and warns you when cash-outs don't match buy-ins,
which is almost always a typo rather than a miracle.

**Payments** — who owes who, as the fewest payments that clear everyone.
Balances are netted first, so nobody pays and gets paid on the same night: if
Kabir owes Tushar $10 and Sid $10, and Sid owes Tushar $3, it settles as Kabir
paying Tushar $13 and Sid $7. Record one (in full or in part) and it comes straight off the
outstanding totals, with a history of everything already settled. A session
can also be settled on its own, straight from the session editor.

**Ghosting** — for someone who stops turning up without settling. Mark them as
ghosted and whatever they owe is written off, split between the people they owe
in proportion to what each is owed (if they were owed money instead, the people
who owed it keep it, split the same way). It shows you exactly who takes on
what before anything changes, and everyone else can then settle up cleanly.
Ghosted players stay on the leaderboard with a 👻 and start switched off in new
sessions. If they come back, **Unghost** puts every balance back as it was.

The write-off is stored as payments marked "written off", so phones still on an
older version of the app get the same balances, just labelled as ordinary
payments. A player can only be removed once they're square, so a removal never
leaves money unaccounted for; anyone removed before that rule existed shows up
on the Payments page with the option to write their balance off.

**Play online** — No-Limit Hold'em with the group, from anywhere. Open the
**Play** tab, **Start a table** (it picks up your stakes and buy-in), and
everyone taps a seat. Cards are dealt by the group's own server, so nobody can
see a hand that isn't theirs, and when the game ends it lands in **Sessions**
like any other night: everyone's buy-ins and cash-outs, on the leaderboard and
in the payments plan, with no typing.

- Full no-limit rules: blinds, minimum raises, side pots, split pots with the
  odd chip going left of the button, and an all-in short of a raise doesn't
  reopen the betting. Uncalled bets come back.
- **Run it twice.** When everyone left in a hand is all-in with cards to come,
  their hands turn face up and each of them is asked "Run it twice?". If they
  all say yes, the rest of the board is dealt twice and every pot (side pots
  too) is split between the two boards; one no, or 15 seconds passing, deals
  it once.
- Bet sizing in a tap (min, ½ pot, ¾ pot, pot, all-in) or to the cent.
- **Line up your move** while someone else is thinking: Check/Fold, Check,
  Call (that amount) or Call any. It plays the moment your turn comes. If the
  bet has changed by then, a lined-up Check or Call is dropped and you decide.
  It only lasts for that round of betting.
- **Show your cards** once a hand is over: took a pot nobody called, or folded
  a winner? Flip them for the table. Hands already shown at a showdown don't
  need it.
- **A chime when it's your turn**, and a double pip with 5 seconds left
  (phones that can also buzz). On iPhone it stays quiet when the phone's on
  silent; on Android it plays at media volume. **Sound off** in the table's
  menu turns it off on that phone, along with the card and chip sounds.
- **It moves like a real table.** Cards are dealt round one at a time and
  yours flip over as they land; the flop, turn and river turn over in the
  middle; chips slide into each bet, sweep into the pot after every round,
  and go to the winner. Folded cards fly into the muck, stacks count up and
  down, and every deal, bet, check and fold has its sound. Phones set to
  reduce motion get the same game without the movement.
- **Everyone can see whose turn it is**: a glow under that player that moves
  round the table as the turn passes, a **Thinking** label, and their name
  and time left in the middle. **SB** and **BB** markers sit by the blinds,
  next to the dealer button.
- The screen stays on while you're sitting at a table, in the Android app and
  in browsers that allow it.
- Everyone has a clock. Run out and you check if you can, fold if you can't,
  and sit out until you tap back in, so one dropped phone can't stall the game.
  On your turn, **+1 min** adds a minute, as often as you like.
- Rebuy between hands, sit out, or leave with what's in front of you (mid-hand
  that folds your cards; an all-in hand plays out first).
- An all-in board runs out a street at a time. Hand history, per-player
  results at the table, and your hand's name ("Two pair, kings and sevens").
- Lost your phone mid-game? Sit down on another one as yourself and you get
  your seat (and your chips) back.
- **Delete a finished game** with the bin on the Play tab (a test game, say).
  It comes off the leaderboard, the player stats, the payments plan and
  Sessions for everyone, and its hand history goes from the server. Anyone
  in the group can, as with any session; payments already made stay.

**The host** — whoever starts a table runs it. From the table's menu they can
change anything as the game goes on, and only they can deal, pause or end it:

- **Blinds:** a small and big blind, or a **single blind** posted by the player
  after the button.
- **Raises:** the standard minimum, or **any amount** (down to 1c, and every
  raise reopens the betting).
- **Run it twice:** allowed or off.
- **Show the rest of the board:** when everyone folds before the river, the
  cards still to come can turn over anyway, faded, to show what would have
  come: **always**, **when asked** (anyone sitting at the table gets a
  **Show the rest** button until the next hand), or **never**. They're drawn
  only once the hand is over, so nobody can see them early, and they change
  nothing.
- **Next hand:** deals itself after a pause the host picks (3–60 seconds), or
  waits for the host to tap **Deal next hand**. **Pause** stops dealing after
  the hand in play.
- **Time to act:** 15 seconds to 2 minutes, or **no limit**.
- **Call the clock** on anyone who has been thinking for over a minute: they
  get 30 seconds and can't take more time. It's the host's answer to a slow
  player, and to someone who walks off at a table with no time limit.
- **Buy-in, seats, table name.**

Blinds, buy-in and the raise rule change from the next hand; everything else
straight away, and every change shows in the hand history. If the host leaves,
the next player round the table takes over; if they just go quiet for a couple
of minutes, anyone sitting there can **Take over as host**.

Online play needs sharing switched on. When a new version of the app changes
online play, whoever owns the group's Supabase project runs
`supabase/schema.sql` once more — see [SETUP.md](SETUP.md#online-play).

**Players** — per-person page with their full history, best and worst nights,
hourly rate when you record how long you played.

**Group activity** — every session, payment and player change, with who made
it. An edit records the numbers on both sides of it ("Sam: -$10 → -$2.50"), so
a quietly rewritten result is visible rather than silent. Set who's using each
phone under **Settings → Who's using this phone**; it's an honour-system record
for a friendly group, not proof against someone determined.

**Your data** — JSON backup, CSV export for spreadsheets (sessions, standings,
payments and outstanding balances), and optional cloud sync so the group shares
one set of numbers.

Defaults are set for a **$10 AUD buy-in at 0.05/0.10 blinds**. Change the
currency, standard buy-in and stakes label under **Settings → Your group**;
amounts are kept to the cent throughout, so small-stakes results stay exact.

The group has exactly one name. When sharing is on it's also what friends type
to join, so it's fixed for as long as the device is connected.

---

## Running it

```bash
npm install
npm run dev          # http://localhost:5173
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Development server with hot reload |
| `npm run build` | Production build into `dist/` |
| `npm run preview` | Serve the production build locally |
| `npm test` | Unit tests for the money, stats, settle-up, ghosting and season logic, plus the online poker engine run in a real Postgres |
| `npm run smoke` | End-to-end test through the real UI (needs `npm run preview` running) |
| `npm run e2e:poker` | Three players at an online table in three browsers, against the real SQL (needs `npm run build` first) |
| `npm run e2e:layout` | Tables of 2 to 9 on phones, a tablet and a laptop: checks nothing ever covers the board (needs `npm run build` first) |
| `npm run icons` | Regenerate every icon from `public/icons/icon.svg` |
| `npm run android:apk` | Build, sync, and produce a debug APK |
| `npm run android:open` | Open the project in Android Studio |

---

## Getting it onto phones

**Live at <https://tusharlachman25.github.io/poker-tracker/>**

### iPhone — install the web app

iOS doesn't allow sideloading, so iPhones get the app as an installable PWA.
It behaves like a normal app: own icon, no browser chrome, works offline.

1. Open the link above in **Safari** (this doesn't work from Chrome on iOS).
2. Share → **Add to Home Screen**.

### Android — install the APK

Download it from the [latest release](https://github.com/TusharLachman25/poker-tracker/releases/latest)
and open it. Android will ask you to allow installing from that source the
first time. Android users can equally install the web app from Chrome.

To rebuild the APK yourself:

```bash
npm run android:apk
# -> android/app/build/outputs/apk/debug/app-debug.apk
```

Requires a JDK (21 works) and the Android SDK. If Gradle can't find the SDK,
point it at yours in `android/local.properties`:

```properties
sdk.dir=C:/Users/you/AppData/Local/Android/Sdk
```

### Publishing an update

```bash
npm run deploy
```

Builds and force-pushes `dist/` to the `gh-pages` branch.

Phones running the installed web app pick up the new version on next launch.
The Android app doesn't auto-update — rebuild the APK and re-send it, or point
people at the web app instead.

> Prefer deploying on every push instead? Grant the token the workflow scope
> with `gh auth refresh -h github.com -s workflow`, then add a GitHub Actions
> Pages workflow. The local script needs no extra permissions, which is why
> it's the default here.

#### A signed release build

Debug APKs are fine for passing round your group. For a Play Store upload you
need a signed release build — create a keystore once:

```bash
keytool -genkey -v -keystore poker-tracker.keystore   -alias poker -keyalg RSA -keysize 2048 -validity 10000
```

then follow the Capacitor signing guide:
<https://capacitorjs.com/docs/android/deploying-to-google-play>

---

## Sharing between friends

Each phone keeps its own copy until you connect it to a group. One person
creates a free Supabase project and a group; everyone else joins with a code.
See **[SETUP.md](SETUP.md)** for the click-by-click version. Roughly:

1. One person creates a Supabase project and runs `supabase/schema.sql`.
2. In the app: **Settings → Set up sharing**, paste the project URL and anon
   key, pick a **group name and password**, tap **Create group**.
3. **Settings → Copy invite for a friend** gives you one message with
   everything the others need. They tap **Join a group** instead.

Nothing is baked into the build. The site is public, so anything shipped in the
bundle would be readable by anyone who found the URL — keeping the credentials
out means only people you've invited can see your numbers. Group names are
guessable, so the password is what actually protects the group; pick a real one.

Edits merge rather than overwrite, so two people can log different sessions on
different phones and nobody's work disappears. Sync runs when the app opens,
regains focus, and shortly after any change.

The same project runs online play: tables, seats and cards live in the
database, behind the same group password. Already sharing from before online
play existed? Re-run `supabase/schema.sql` in the SQL Editor once; it's safe
on a live project and leaves your data alone.

Free-tier Supabase is far more than a home game will ever need.

---

## How it's built

- **React + TypeScript + Vite**, no UI framework — the styling is a small
  hand-written design system in `src/index.css`
- **Zustand** for state, persisted to `localStorage` on every change
- **Capacitor** wraps the same build as an Android app
- **vite-plugin-pwa** makes the web build installable and offline-capable
  (deliberately skipped in the native build, where it would only serve a stale
  UI after an app update)
- The profit chart is hand-drawn SVG — no charting library

### Online play

The game runs in the database, not on anyone's phone. If a phone dealt the
cards, whoever held it could open the dev tools and read every hand; instead
`supabase/schema.sql` holds the whole engine as Postgres functions (betting,
side pots, hand ranking, the clock) and a phone only ever gets back what its
player is allowed to see. Cards are drawn from a secure random source at the
moment they're dealt, so there's never a stored deck to read the turn from.

- Every call takes the group password; acting for a seat also takes a secret
  token handed out when you sit down, kept on that phone only.
- Each table call locks the table row, so two phones acting at once are
  handled one after the other.
- There's no server-side timer. Every phone at the table asks "anything new?"
  every two seconds (a few bytes when nothing has changed), and each of those
  calls first catches the table up with the clock: timeouts, the next deal.
- Supabase Realtime makes it instant: the phone that acted nudges the others
  over a broadcast channel. The nudge carries nothing, so it can't leak
  anything; if Realtime is unavailable the polling keeps the game going.
- A finished game becomes a session under an id derived from the table's, so
  phones recording it at once merge into one record. One player's phone
  records it straight away; the rest only step in if it hasn't synced to them
  within about 20 seconds.

The host and the house rules (single blind, raises of any size, running it
twice, showing the rest of the board, who deals) are part of the same SQL. Host actions need the host's
phone or the host player's own seat; the schema file only ever adds to the
tables, so re-running it upgrades a live project in place.

The engine is tested in a real Postgres (PGlite, Postgres compiled to
WebAssembly): known hands and rules cases, a check of the hand ranking against
a separately written brute-force evaluator on thousands of random hands, and
a fuzz test that plays hundreds of random hands at tables with random house
rules (odd raises, all-ins, running it twice, showing the rest of the board,
timeouts, people leaving mid-hand, rebuys, the host changing the rules
mid-game) checking after every action that every chip is accounted for, no
card is dealt twice, and each pot -- and each half of a pot run twice -- went
to the right hand.

The table is laid out in pixels for the screen it's on (`layout.ts`): the
seats go round the rail evenly, but never level with the board where there
isn't room beside it, and chips and buttons take the nearest free spot in
front of their player. `npm run e2e:layout` opens every table size on phones
from 320px wide up to a laptop and fails if anything covers a board card.
`FUZZ_HANDS=2000 npx vitest run supabase/tests/fuzz.test.ts` for a longer run.

### Layout

```
src/
  lib/
    types.ts      Domain model. All money is integer cents.
    money.ts      Parsing and formatting
    stats.ts      Leaderboard, per-player stats, outstanding balances
    settle.ts     Who-pays-whom
    ghost.ts      Writing off a ghosted player's balance
    seasons.ts    Which season a session or payment belongs to
    activity.ts   Audit-log entries and session diffing
    merge.ts      Last-write-wins merge used by sync
    store.ts      Zustand store + persistence
    sync.ts       Supabase client (lazy-loaded)
    exchange.ts   JSON/CSV export and import
    poker/        Online play: API calls, the live-table hook, seat tokens,
                  recording a finished game, bet sizes, the hand history
  components/     Shared UI, icons, the chart, playing cards, table settings
  screens/        One file per screen (Play.tsx and PokerTable.tsx for online)
supabase/
  schema.sql      Run this in the Supabase SQL editor
  tests/          The poker engine and house rules, tested in PGlite
scripts/
  generate-icons.mjs
  smoke-test.mjs
  poker-e2e.mjs   Three browsers at one table, with a local stand-in for Supabase
  poker-layout.mjs  Every table size on every screen size, checking the board stays clear
```

### A note on the money

Amounts are stored as **integer cents** everywhere and only converted for
display. Poker maths is a lot of adding and subtracting, and floating point
drifts — `0.1 + 0.2` famously isn't `0.3`. Integers don't. `npm test` locks this
down along with the settle-up algorithm.
