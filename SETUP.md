# Sharing the ledger with your friends

Out of the box the app keeps everything on your own phone. That's fine for one
person, but you want the group to see the same numbers — so this connects the
app to a free Supabase project that holds one shared ledger.

**One person does steps 1–3. Everyone else only does step 5.**

Nothing is stored in the app itself: the site is public, so credentials shipped
in the build would be readable by anyone who found the URL. Keeping them out
means only people you've sent the code to can see your numbers.

Budget about five minutes. The free tier is far more than a home game needs, and
there's no credit card.

> **Already sharing, and want online play — or an update to it?** Only the
> person who owns the Supabase project does anything: open the project's
> **SQL Editor**, paste in the whole of `supabase/schema.sql` again, and click
> **Run**. It's safe on a project that's in use — it adds what's missing, keeps
> any game already going, and leaves your ledger alone. Everyone else just
> opens the app. Do this whenever the Play tab says your group's database
> needs a one-time update.

---

## 1. Create the Supabase project

1. Go to <https://supabase.com> and sign up (GitHub login is quickest).
2. **New project**. Name it anything — "poker" is fine.
3. Pick a database password. You won't need it again; save it somewhere anyway.
4. Choose the region closest to you.
5. Wait a minute or two while it spins up.

## 2. Create the table

1. In the left sidebar open **SQL Editor**.
2. Click **New query**.
3. Open `supabase/schema.sql` from this project, copy the whole file, paste it in.
4. Click **Run**.

You should see "Success. No rows returned." That's correct — it created tables
and functions, not data. The same file sets up online play, so there's nothing
extra to do for that.

## 3. Copy your two values

1. Left sidebar → **Settings** (the gear) → **API**.
2. Copy the **Project URL** — looks like `https://abcdefgh.supabase.co`.
3. Copy the **anon public** key — a long string starting `eyJ…`.

> **Is the anon key safe to share?** Yes, with your friends. It's designed to
> ship inside client apps. The `ledgers` table has row-level security switched
> on with no policies, so the key alone can't read or write anything — every
> operation goes through a function that also demands your group code. Don't
> post it publicly, but sending it to your poker group is exactly its job.
>
> The **service_role** key is the dangerous one. Never put that in the app.

## 4. Start the group

In the app:

1. **Settings** → **Set up sharing**
2. Paste the Project URL and the anon key
3. Leave it on **Start a group**
4. Pick a **group name** and a **password**, then tap **Create group**

The name is what your friends type to find the group — "Friday Night Crew" is
the idea. It's the same name the app shows everywhere, so pick the one you
actually call your game. The password is at least 8 characters and is what actually protects
it, so don't make it `poker123`.

This uploads whatever is already on your phone, so if you've been logging
sessions already, nothing is lost.

## 5. Everyone else joins

In the app, **Settings → Copy invite for a friend** puts everything they need
into one message you can paste into your group chat: the site link, the group
name and password, and the two Supabase values.

On their phone: **Settings → Set up sharing → Join a group**, fill in the four
fields, tap **Join group**.

Capitals and spacing in the group name don't matter — "friday night crew" finds
the same group as "Friday Night Crew". The password is exact.

They'll pull down the group's history, and anything they'd already logged
locally gets merged in rather than thrown away.

---

---

## How syncing behaves

- Syncs when the app opens, when it comes back to the foreground, a couple of
  seconds after any edit, and once a minute while you have it open.
- The sync button in the top bar shows the current state; tap it to force one.
- **Edits merge, they don't overwrite.** Every player and session carries a
  timestamp. Two people logging different sessions on different phones both keep
  their work — only edits to the *same* record conflict, and the newer one wins.
- Deletes are tombstoned, so deleting a session on one phone doesn't come back
  from another phone's older copy.
- Offline is fine. Changes queue locally and go up next time you have signal.

## Online play

Once sharing is on, the **Play** tab lists your group's tables. Someone taps
**Start a table** and becomes its host; everyone else opens it and taps a
seat. When the game ends — the host taps **End the game** in the table's menu,
or the last player leaves — every buy-in and cash-out goes into **Sessions**
for the whole group.

- **Who you are:** sitting down uses the player this phone is set to (Play asks
  the first time, or **Settings → Who's using this phone**). Results go on that
  player's line in the standings.
- **The host** sets the stakes (two blinds or a single blind), the buy-in, the
  time to act, whether raises can be any size, whether running it twice is
  allowed, and whether each hand deals itself or waits for them to tap
  **Deal next hand**. They can change any of it mid-game from the table's menu
  (new blinds and buy-in start with the next hand), pause dealing, and end the
  game. Nobody else can. If the host leaves, the next player round the table
  takes over; if they disappear without leaving, anyone sitting there can
  **Take over as host** once they've been gone a couple of minutes.
- **The cards are dealt by your Supabase project,** not by anyone's phone, so
  nobody can peek at someone else's hand from the app — including by poking
  around in the browser. One honest caveat: the person who owns the Supabase
  project could, in principle, open the table data in the dashboard while a
  hand is being played and see dealt cards — the same way whoever deals a
  home game could sneak a look. Cards still to come don't exist until they're
  dealt, so not even they can see the turn or river early.
- **The clock:** each table has a time to act (30 seconds unless you choose
  otherwise, or no limit). Run out and you check if you can or fold if you
  can't, then sit out until you tap **I'm back**. A dropped connection never
  stalls a table with a clock. On your turn, **+1 min** adds a minute, as
  often as you like. Once someone has been thinking for a minute, the host
  gets **Call the clock**: that player has 30 seconds left and can't take
  more time. At a table with no limit, that's how the host moves on from
  someone who has walked away.
  A move you've lined up (Check/Fold, Call any and so on) is played by the
  server, so it still happens if your phone locks.
- **Sound:** a chime when it's your turn and a warning with 5 seconds left,
  plus the sounds of cards and chips. Phones only allow sound once you've
  tapped the screen, so after reopening a table you're already sitting at,
  tap it once. On iPhone the silent switch mutes it; on Android it follows
  media volume. Each phone can turn it all off under the table's menu →
  **Sound off**.
- **Switching phones mid-game:** open the table on the new phone as the same
  player and tap **Play from this phone instead**. Your seat and chips come
  with you once the old phone has been quiet for half a minute.
- **Instant updates** use Supabase Realtime, which is on by default for new
  projects. If it's switched off, the game still works; it's just a second or
  two slower to show other people's moves.
- A table nobody has touched for 12 hours is closed automatically and everyone
  is paid out, so a forgotten game can't hold chips hostage.
- **Deleting a finished game** (the bin next to it on the Play tab) removes
  the table and its hand history from your Supabase project, and the night
  from the group's ledger: Sessions, the leaderboard, stats and the payments
  plan, on every phone. It can't be undone.

## Who can see your numbers

Anyone with the group name and password can read and edit that group's ledger.
That's the intended design — it's your poker group, not a bank.

Group names are easy to guess, so the password is doing the real work. Pick
something that isn't obvious, and don't reuse a password you care about.

If it gets out, make a new group: **Settings → Disconnect this device**, then
**Set up sharing → Start a group** with a new name. The old row stays in your
Supabase project until you delete it from the Table Editor.

---

## If something goes wrong

**"That group name and password don't match a group"** — usually a typo in the
password, which is case-sensitive and exact. The group name is forgiving about
capitals and spacing, but it does have to be the same words.

**"A group with that name already exists"** — someone in your Supabase project
already used it. Pick a different name, or join the existing group instead.

**"Could not reach the group"** — usually no network. It can also mean the SQL
in step 2 didn't run; go back to the SQL Editor and check the `ledgers` table
exists under **Table Editor**.

**Nothing syncs and there's no error** — check Settings shows your group name. If
it offers "Set up sharing" instead, that device isn't connected.

**"Your group's database needs a one-time update for online play"** — the
Supabase project was set up before online play existed, or before the latest
version of it. Whoever owns it re-runs `supabase/schema.sql` in the SQL Editor
(safe on a live project, games in progress included), then everyone reopens
the Play tab.

**"You're already sitting at this table on another device"** — your old phone
is still connected. Leave the table there, or wait half a minute after closing
the app on it, then try again.

**Numbers look wrong after joining** — a device joining a group merges its local
data in. If someone had test sessions on their phone, those are now in the group.
Delete them from the Sessions tab; the deletion syncs to everyone.

## Backing up

Cloud sync is convenience, not a backup — anyone in the group can delete things.
**Settings → Export backup** writes a JSON file with everything in it, and
**Restore from backup** reads it back. Worth doing occasionally if the stakes
are ever meaningful.
