-- ===========================================================================
-- Poker Tracker — Supabase schema
--
-- Paste this whole file into your Supabase project's SQL Editor and run it.
-- Takes about ten seconds. See SETUP.md for the click-by-click version.
--
-- Safe to run again on a project that already has it: it only creates what's
-- missing and replaces the functions, so no data is touched. That is also how
-- an existing group picks up online play -- run the whole file once more.
--
-- Design note: the anon key is meant to be public, so the tables themselves
-- are locked down and all access goes through SECURITY DEFINER functions that
-- each require the group's password. Without it you cannot read, write, or
-- even confirm that a given group exists.
--
-- Group names are guessable by design, so the password is the only thing
-- protecting a group -- hence the 8-character minimum enforced below.
-- ===========================================================================

create table if not exists public.ledgers (
  id          text primary key,
  secret      text        not null,
  data        jsonb       not null default '{"players":[],"sessions":[]}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- RLS on with no policies = the anon role cannot touch this table directly.
alter table public.ledgers enable row level security;

-- --------------------------------------------------------------------------
-- ledger_create: claim a new group name
-- --------------------------------------------------------------------------
create or replace function public.ledger_create(p_id text, p_secret text, p_data jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if length(coalesce(p_secret, '')) < 8 then
    raise exception 'password too short';
  end if;

  insert into public.ledgers (id, secret, data)
  values (upper(p_id), p_secret, coalesce(p_data, '{}'::jsonb));
exception
  when unique_violation then
    raise exception 'that group name is already taken';
end;
$$;

-- --------------------------------------------------------------------------
-- ledger_pull: read a group's data
-- --------------------------------------------------------------------------
create or replace function public.ledger_pull(p_id text, p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  result jsonb;
begin
  select data into result
  from public.ledgers
  where id = upper(p_id) and secret = p_secret;

  if not found then
    raise exception 'invalid group name or password';
  end if;

  return result;
end;
$$;

-- --------------------------------------------------------------------------
-- ledger_push: overwrite a group's data (the app merges before calling this)
-- --------------------------------------------------------------------------
create or replace function public.ledger_push(p_id text, p_secret text, p_data jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.ledgers
  set data = p_data, updated_at = now()
  where id = upper(p_id) and secret = p_secret;

  if not found then
    raise exception 'invalid group name or password';
  end if;
end;
$$;

-- The app talks to these as the anonymous role; the secret is the gate.
revoke all on function public.ledger_create(text, text, jsonb) from public;
revoke all on function public.ledger_pull(text, text) from public;
revoke all on function public.ledger_push(text, text, jsonb) from public;

grant execute on function public.ledger_create(text, text, jsonb) to anon, authenticated;
grant execute on function public.ledger_pull(text, text)          to anon, authenticated;
grant execute on function public.ledger_push(text, text, jsonb)   to anon, authenticated;


-- ===========================================================================
-- Online play
--
-- No-Limit Hold'em for the group, run entirely in the database, so no phone
-- ever holds a card it shouldn't see. Every call needs the group's password,
-- like the ledger functions above, and acting for a seat also needs the
-- secret token handed to whoever sat in it.
--
-- Cards are drawn the moment they're dealt rather than shuffled up front, so
-- there is never a stored deck to read the turn and river from. Whoever owns
-- the Supabase project can still see dealt hole cards in the dashboard while
-- a hand is being played -- much as whoever deals a home game could sneak a
-- look. Nobody else can.
--
-- All money is integer cents, the same as the ledger: one chip is one cent.
-- ===========================================================================

create table if not exists public.poker_tables (
  id            text primary key default gen_random_uuid()::text,
  ledger_id     text not null references public.ledgers (id) on delete cascade,
  name          text not null,
  -- 0 for a single-blind game: only the big blind is posted.
  small_blind   integer not null check (small_blind >= 0),
  big_blind     integer not null check (big_blind >= small_blind),
  buy_in        integer not null check (buy_in >= big_blind),
  max_seats     integer not null check (max_seats between 2 and 9),
  -- 0 for no limit: a player thinks as long as they like.
  turn_seconds  integer not null check (turn_seconds = 0 or turn_seconds between 10 and 300),
  created_by    text not null default '',
  created_at    timestamptz not null default now(),
  started_at    timestamptz,
  closed_at     timestamptz,
  -- Set by "End game": the table closes once the hand in play is over.
  end_requested boolean not null default false,

  -- The hand in play.
  hand_no       integer not null default 0,
  -- waiting | preflop | flop | turn | river | decide | showdown | closed.
  -- "decide" is everyone all-in, choosing whether to run it twice.
  -- "showdown" is a finished hand on screen until the next, however it ended.
  phase         text not null default 'waiting',
  button        integer,
  board         integer[] not null default '{}',
  -- The amount to match this betting round, and the size of the last full
  -- raise (the least the next raise must add).
  current_bet   integer not null default 0,
  min_raise     integer not null default 0,
  to_act        integer,
  deadline      timestamptz,
  next_hand_at  timestamptz,
  last_result   jsonb,

  -- Bumped on every change, so a phone can ask "anything new?" cheaply.
  version       bigint not null default 1,
  updated_at    timestamptz not null default now()
);

create index if not exists poker_tables_ledger on public.poker_tables (ledger_id, closed_at);

create table if not exists public.poker_seats (
  table_id     text not null references public.poker_tables (id) on delete cascade,
  seat         integer not null,
  -- The ledger player sitting here, so results land on the right person.
  player_id    text not null,
  name         text not null,
  token        text not null unique,
  stack        integer not null default 0 check (stack >= 0),
  -- Dealt into the hand in play. Folded players stay in_hand until it ends.
  in_hand      boolean not null default false,
  folded       boolean not null default false,
  all_in       boolean not null default false,
  street_bet   integer not null default 0 check (street_bet >= 0),
  hand_bet     integer not null default 0 check (hand_bet >= 0),
  -- The bet they last acted facing, this round; null until they act. Decides
  -- whether a raise since then reopens the betting for them.
  acted_level  integer,
  hole         integer[],
  sitting_out  boolean not null default false,
  -- Left mid-hand: already paid out, but their chips in the pot stay put
  -- until the hand is over, and so does this row.
  leaving      boolean not null default false,
  joined_at    timestamptz not null default now(),
  last_seen    timestamptz not null default now(),
  primary key (table_id, seat)
);

-- One seat per person per table.
create unique index if not exists poker_seats_player
  on public.poker_seats (table_id, player_id) where not leaving;

-- --------------------------------------------------------------------------
-- Added in 1.3: table hosts, house rules, and running it twice.
--
-- Written as additions to the tables above, so running this file again
-- upgrades a project set up with 1.2 and keeps any game already going.
-- --------------------------------------------------------------------------

-- Single-blind games have no small blind.
alter table public.poker_tables drop constraint if exists poker_tables_small_blind_check;
alter table public.poker_tables add constraint poker_tables_small_blind_check check (small_blind >= 0);

-- House rules the host sets: raises of any size rather than at least the
-- last raise; whether all-in players may run the board twice; and whether
-- the next hand deals itself after a pause or waits for the host.
alter table public.poker_tables add column if not exists any_raise  boolean not null default false;
alter table public.poker_tables add column if not exists run_twice  boolean not null default true;
alter table public.poker_tables add column if not exists auto_deal  boolean not null default true;
alter table public.poker_tables add column if not exists deal_delay integer not null default 5;
alter table public.poker_tables drop constraint if exists poker_tables_deal_delay_check;
alter table public.poker_tables add constraint poker_tables_deal_delay_check check (deal_delay between 2 and 60);
-- No new hand starts while paused.
alter table public.poker_tables add column if not exists paused     boolean not null default false;
-- Blinds or raise rule changed during a hand, waiting for the next one.
alter table public.poker_tables add column if not exists pending    jsonb;
-- The second board, when a hand is run twice.
alter table public.poker_tables add column if not exists board2     integer[] not null default '{}';

-- The host: whoever opened the table, until they leave it. Their phone gets
-- host_token; sitting at the table as the host player works from any phone.
alter table public.poker_tables add column if not exists host_player_id text;
alter table public.poker_tables add column if not exists host_name      text;
alter table public.poker_tables add column if not exists host_token     text;
alter table public.poker_tables add column if not exists host_seen      timestamptz;

-- Each player's answer to "run it twice?": null until they say.
alter table public.poker_seats add column if not exists rit_vote boolean;

-- Added in 1.4: an action queued before your turn comes round ("check/fold",
-- "check", "call 0.20", "call any"), played the moment it does -- even if
-- your phone has gone to sleep. Good for one betting round.
alter table public.poker_seats add column if not exists pre_action text;
alter table public.poker_seats add column if not exists pre_amount integer;

-- Added in 1.5: no limit on the time to act (turn_seconds 0); when the turn
-- in play began and whether the host has called the clock on it, which
-- stops the player taking more time; and who posted this hand's blinds.
alter table public.poker_tables drop constraint if exists poker_tables_turn_seconds_check;
alter table public.poker_tables add constraint poker_tables_turn_seconds_check
  check (turn_seconds = 0 or turn_seconds between 10 and 300);
alter table public.poker_tables add column if not exists turn_started timestamptz;
alter table public.poker_tables add column if not exists clock_called boolean not null default false;
alter table public.poker_tables add column if not exists sb_seat      integer;
alter table public.poker_tables add column if not exists bb_seat      integer;

-- Added in 1.7: the rest of the board, after everyone folds -- what would
-- have come had the hand gone on. The host chooses never, always, or when a
-- player asks. The cards are drawn only once the hand is over, from those
-- nobody has seen, so they can't be known early and change nothing.
alter table public.poker_tables add column if not exists rabbit_hunt  text not null default 'never';
alter table public.poker_tables drop constraint if exists poker_tables_rabbit_hunt_check;
alter table public.poker_tables add constraint poker_tables_rabbit_hunt_check
  check (rabbit_hunt in ('never', 'always', 'ask'));
alter table public.poker_tables add column if not exists rabbit_cards integer[] not null default '{}';

-- A table already open from 1.2 has no host: whoever has been sitting there
-- longest becomes it.
update public.poker_tables t
   set host_player_id = s.player_id, host_name = s.name
  from (select distinct on (table_id) table_id, player_id, name
          from public.poker_seats
         where not leaving
         order by table_id, joined_at) s
 where t.host_player_id is null and t.closed_at is null and s.table_id = t.id;

-- What each person has put on and taken off a table, across every time they
-- sat down. This is what becomes the session in the ledger.
create table if not exists public.poker_entries (
  table_id    text not null references public.poker_tables (id) on delete cascade,
  player_id   text not null,
  name        text not null,
  bought_in   integer not null default 0,
  cashed_out  integer not null default 0,
  primary key (table_id, player_id)
);

create table if not exists public.poker_events (
  id        bigserial primary key,
  table_id  text not null references public.poker_tables (id) on delete cascade,
  hand_no   integer not null,
  at        timestamptz not null default now(),
  data      jsonb not null
);

create index if not exists poker_events_table on public.poker_events (table_id, id desc);

-- RLS on with no policies, as with the ledger: only the functions get in.
alter table public.poker_tables  enable row level security;
alter table public.poker_seats   enable row level security;
alter table public.poker_entries enable row level security;
alter table public.poker_events  enable row level security;

-- The engine's internals live in their own schema, which the API doesn't
-- expose and the anon role can't use, so none of them can be called directly.
create schema if not exists poker;
revoke all on schema poker from public;

-- --------------------------------------------------------------------------
-- Small helpers
-- --------------------------------------------------------------------------

create or replace function poker.ms(p_at timestamptz)
returns bigint
language sql
stable
set search_path = public
as $$
  select (extract(epoch from p_at) * 1000)::bigint
$$;

-- A hand is being played: cards are out and chips are in the middle. That
-- includes "decide", when everyone is all-in and choosing how to run it.
create or replace function poker.in_play(p_phase text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_phase in ('preflop', 'flop', 'turn', 'river', 'decide')
$$;

-- A uniformly random integer in [0, p_n), from the operating system's secure
-- random source (gen_random_uuid), not the predictable random().
create or replace function poker.rand(p_n integer)
returns integer
language plpgsql
volatile
set search_path = public
as $$
declare
  v_limit bigint;
  v       bigint;
begin
  if p_n is null or p_n < 1 then
    raise exception 'poker.rand: bad range %', p_n;
  end if;
  -- 48 random bits: the last 12 hex digits of a v4 UUID carry no version or
  -- variant bits. Values past the last whole multiple of p_n are redrawn, so
  -- every outcome is exactly as likely as every other.
  v_limit := 281474976710656 - (281474976710656 % p_n);
  loop
    v := ('x' || substr(replace(gen_random_uuid()::text, '-', ''), 21, 12))::bit(48)::bigint;
    exit when v < v_limit;
  end loop;
  return (v % p_n)::integer;
end;
$$;

-- One card from those not yet dealt this hand. Cards are 0..51:
-- rank = card / 4 + 2 (2..14, ace high), suit = card % 4 (clubs, diamonds,
-- hearts, spades). p_seat names who the card is for (null for the board);
-- the draw doesn't depend on it, but it lets tests arrange particular hands.
create or replace function poker.deal_card(p_table text, p_seat integer)
returns integer
language plpgsql
volatile
set search_path = public
as $$
declare
  v_used integer[];
  v_left integer[];
begin
  select t.board || t.board2 || t.rabbit_cards || coalesce((
           select array_agg(c)
           from public.poker_seats s, unnest(s.hole) c
           where s.table_id = p_table
         ), '{}')
    into v_used
    from public.poker_tables t
   where t.id = p_table;

  select array_agg(x) into v_left
    from generate_series(0, 51) x
   where x <> all (v_used);

  return v_left[1 + poker.rand(cardinality(v_left))];
end;
$$;

create or replace function poker.log(p_table text, p_data jsonb)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  insert into public.poker_events (table_id, hand_no, data)
  select id, hand_no, p_data from public.poker_tables where id = p_table;
end;
$$;

create or replace function poker.bump(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  update public.poker_tables
     set version = version + 1, updated_at = now()
   where id = p_table;
end;
$$;

-- --------------------------------------------------------------------------
-- Hand ranking
--
-- A hand's score is one integer, so comparing hands is comparing numbers:
-- category (0 high card .. 8 straight flush) then up to five tie-break ranks,
-- packed in base 15.
-- --------------------------------------------------------------------------

create or replace function poker.pack(p_category integer, p_ranks integer[])
returns integer
language plpgsql
immutable
set search_path = public
as $$
declare
  v integer := p_category;
  i integer;
begin
  for i in 1..5 loop
    v := v * 15 + coalesce(p_ranks[i], 0);
  end loop;
  return v;
end;
$$;

-- The highest n of a list of ranks, highest first.
create or replace function poker.top(p_ranks integer[], p_n integer)
returns integer[]
language sql
immutable
set search_path = public
as $$
  select coalesce(array_agg(x order by x desc), '{}')
  from (select x from unnest(p_ranks) x order by x desc limit p_n) q
$$;

-- Ranks present in a bit set (bit r set for rank r), highest first.
create or replace function poker.ranks_of(p_bits integer)
returns integer[]
language sql
immutable
set search_path = public
as $$
  select coalesce(array_agg(r order by r desc), '{}')
  from generate_series(2, 14) r
  where (p_bits >> r) & 1 = 1
$$;

-- The top card of the best straight in a rank bit set, or 0 if there is none.
create or replace function poker.straight_high(p_bits integer)
returns integer
language plpgsql
immutable
set search_path = public
as $$
declare
  v_high integer;
  v_run  integer;
begin
  for v_high in reverse 14..6 loop
    v_run := 31 << (v_high - 4);
    if (p_bits & v_run) = v_run then
      return v_high;
    end if;
  end loop;
  -- The wheel, A-2-3-4-5, with the ace playing low. 60 is ranks 2 to 5.
  if (p_bits & 60) = 60 and (p_bits & (1 << 14)) <> 0 then
    return 5;
  end if;
  return 0;
end;
$$;

-- The best five-card hand among any number of cards (two to seven).
create or replace function poker.score(p_cards integer[])
returns integer
language plpgsql
immutable
set search_path = public
as $$
declare
  v_count     integer[] := array_fill(0, array[14]);
  v_suits     integer[] := array_fill(0, array[4]);
  v_suit_bits integer[] := array_fill(0, array[4]);
  v_bits      integer := 0;
  v_flush     integer := 0;
  v_high      integer;
  v_quad      integer := 0;
  v_trips     integer[] := '{}';
  v_pairs     integer[] := '{}';
  v_singles   integer[] := '{}';
  c integer;
  r integer;
  s integer;
begin
  foreach c in array coalesce(p_cards, '{}') loop
    r := c / 4 + 2;
    s := c % 4 + 1;
    v_count[r] := v_count[r] + 1;
    v_suits[s] := v_suits[s] + 1;
    v_suit_bits[s] := v_suit_bits[s] | (1 << r);
    v_bits := v_bits | (1 << r);
  end loop;

  for s in 1..4 loop
    if v_suits[s] >= 5 then
      v_flush := s;
    end if;
  end loop;

  if v_flush > 0 then
    v_high := poker.straight_high(v_suit_bits[v_flush]);
    if v_high > 0 then
      return poker.pack(8, array[v_high]);
    end if;
  end if;

  for r in reverse 14..2 loop
    if v_count[r] = 4 then
      v_quad := r;
    elsif v_count[r] = 3 then
      v_trips := v_trips || r;
    elsif v_count[r] = 2 then
      v_pairs := v_pairs || r;
    elsif v_count[r] = 1 then
      v_singles := v_singles || r;
    end if;
  end loop;

  if v_quad > 0 then
    return poker.pack(7, array[v_quad] || poker.top(v_trips || v_pairs || v_singles, 1));
  end if;

  if cardinality(v_trips) >= 2 or (cardinality(v_trips) = 1 and cardinality(v_pairs) >= 1) then
    return poker.pack(6, array[v_trips[1], greatest(coalesce(v_trips[2], 0), coalesce(v_pairs[1], 0))]);
  end if;

  if v_flush > 0 then
    return poker.pack(5, poker.top(poker.ranks_of(v_suit_bits[v_flush]), 5));
  end if;

  v_high := poker.straight_high(v_bits);
  if v_high > 0 then
    return poker.pack(4, array[v_high]);
  end if;

  if cardinality(v_trips) = 1 then
    return poker.pack(3, array[v_trips[1]] || poker.top(v_singles, 2));
  end if;

  if cardinality(v_pairs) >= 2 then
    return poker.pack(2, array[v_pairs[1], v_pairs[2]] || poker.top(v_pairs[3:] || v_singles, 1));
  end if;

  if cardinality(v_pairs) = 1 then
    return poker.pack(1, array[v_pairs[1]] || poker.top(v_singles, 3));
  end if;

  return poker.pack(0, poker.top(v_singles, 5));
end;
$$;

create or replace function poker.rank_name(p_rank integer)
returns text
language sql
immutable
set search_path = public
as $$
  select (array['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
                'ten', 'jack', 'queen', 'king', 'ace'])[p_rank - 1]
$$;

create or replace function poker.rank_plural(p_rank integer)
returns text
language sql
immutable
set search_path = public
as $$
  select case when p_rank = 6 then 'sixes' else poker.rank_name(p_rank) || 's' end
$$;

-- "Full house, kings full of sevens".
create or replace function poker.describe(p_score integer)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_category integer := p_score / 759375;
  r1 integer := (p_score / 50625) % 15;
  r2 integer := (p_score / 3375) % 15;
begin
  return case v_category
    when 8 then case when r1 = 14 then 'Royal flush'
                     else 'Straight flush, ' || poker.rank_name(r1) || ' high' end
    when 7 then 'Four of a kind, ' || poker.rank_plural(r1)
    when 6 then 'Full house, ' || poker.rank_plural(r1) || ' full of ' || poker.rank_plural(r2)
    when 5 then 'Flush, ' || poker.rank_name(r1) || ' high'
    when 4 then 'Straight, ' || poker.rank_name(r1) || ' high'
    when 3 then 'Three of a kind, ' || poker.rank_plural(r1)
    when 2 then 'Two pair, ' || poker.rank_plural(r1) || ' and ' || poker.rank_plural(r2)
    when 1 then 'Pair of ' || poker.rank_plural(r1)
    else initcap(poker.rank_name(r1)) || ' high'
  end;
end;
$$;

-- --------------------------------------------------------------------------
-- Betting
-- --------------------------------------------------------------------------

-- The most any opponent still in the hand could have in front of them this
-- round. Nobody is ever asked to put in more than that: chips beyond what
-- anyone can match would only come straight back.
create or replace function poker.cap(p_table text, p_seat integer)
returns integer
language plpgsql
stable
set search_path = public
as $$
declare
  v integer;
begin
  select coalesce(max(street_bet + stack), 0) into v
    from public.poker_seats
   where table_id = p_table and seat <> p_seat and in_hand and not folded;
  return v;
end;
$$;

create or replace function poker.to_call(p_table text, p_seat integer)
returns integer
language plpgsql
stable
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  select * into t from public.poker_tables where id = p_table;
  select * into s from public.poker_seats where table_id = p_table and seat = p_seat;
  return greatest(0, least(least(t.current_bet, poker.cap(p_table, p_seat)) - s.street_bet, s.stack));
end;
$$;

-- Whether this player may raise. Not if an all-in short of a full raise is
-- all that has happened since they last acted (it doesn't reopen the
-- betting), not if nobody could call a raise, and not without the chips to
-- go past a call.
create or replace function poker.can_raise(p_table text, p_seat integer)
returns boolean
language plpgsql
stable
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  select * into t from public.poker_tables where id = p_table;
  select * into s from public.poker_seats where table_id = p_table and seat = p_seat;
  if not found or not s.in_hand or s.folded or s.all_in then
    return false;
  end if;
  return (s.acted_level is null or t.current_bet - s.acted_level >= t.min_raise)
     and poker.cap(p_table, p_seat) > t.current_bet
     and s.street_bet + s.stack > t.current_bet;
end;
$$;

-- Whether the betting round is still waiting on this player: they face a bet
-- they haven't matched, or they haven't acted yet and a bet from them could
-- still be answered.
create or replace function poker.needs_action(p_table text, p_seat integer)
returns boolean
language plpgsql
stable
set search_path = public
as $$
declare
  t     public.poker_tables;
  s     public.poker_seats;
  v_cap integer;
begin
  select * into s from public.poker_seats where table_id = p_table and seat = p_seat;
  if not found or not s.in_hand or s.folded or s.all_in then
    return false;
  end if;
  select * into t from public.poker_tables where id = p_table;
  v_cap := poker.cap(p_table, p_seat);
  if s.street_bet < least(t.current_bet, v_cap) then
    return true;
  end if;
  return s.acted_level is null and v_cap > s.street_bet;
end;
$$;

-- The first seat after p_from, going round the table, that the betting is
-- waiting on. Null when the round is over.
create or replace function poker.next_actor(p_table text, p_from integer)
returns integer
language plpgsql
stable
set search_path = public
as $$
declare
  v_n integer;
  r   record;
begin
  select max_seats into v_n from public.poker_tables where id = p_table;
  for r in
    select seat from public.poker_seats
     where table_id = p_table
     order by ((seat - coalesce(p_from, -1) - 1) % v_n + v_n) % v_n
  loop
    if poker.needs_action(p_table, r.seat) then
      return r.seat;
    end if;
  end loop;
  return null;
end;
$$;

-- The next seat after p_from that is dealt into this hand.
create or replace function poker.next_in_hand(p_table text, p_from integer)
returns integer
language plpgsql
stable
set search_path = public
as $$
declare
  v_n    integer;
  v_seat integer;
begin
  select max_seats into v_n from public.poker_tables where id = p_table;
  select seat into v_seat
    from public.poker_seats
   where table_id = p_table and in_hand
   order by ((seat - p_from - 1) % v_n + v_n) % v_n
   limit 1;
  return v_seat;
end;
$$;

create or replace function poker.post(p_table text, p_seat integer, p_amount integer, p_kind text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  v_amount integer;
  v_name   text;
begin
  select least(stack, p_amount), name into v_amount, v_name
    from public.poker_seats where table_id = p_table and seat = p_seat;
  update public.poker_seats
     set stack = stack - v_amount,
         street_bet = street_bet + v_amount,
         hand_bet = hand_bet + v_amount,
         all_in = (stack - v_amount = 0)
   where table_id = p_table and seat = p_seat;
  perform poker.log(p_table, jsonb_build_object('k', p_kind, 'seat', p_seat, 'name', v_name, 'amount', v_amount));
end;
$$;

-- A bet nobody called goes back to whoever made it. Chips a folded player
-- left behind stay in the pot.
create or replace function poker.return_uncalled(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  v_top    record;
  v_next   integer;
  v_back   integer;
begin
  select seat, name, street_bet into v_top
    from public.poker_seats
   where table_id = p_table and in_hand and not folded
   order by street_bet desc
   limit 1;
  if not found or v_top.street_bet = 0 then
    return;
  end if;

  select coalesce(max(street_bet), 0) into v_next
    from public.poker_seats
   where table_id = p_table and seat <> v_top.seat;

  v_back := v_top.street_bet - v_next;
  if v_back > 0 then
    update public.poker_seats
       set stack = stack + v_back,
           street_bet = street_bet - v_back,
           hand_bet = hand_bet - v_back,
           all_in = false
     where table_id = p_table and seat = v_top.seat;
    perform poker.log(p_table, jsonb_build_object('k', 'return', 'seat', v_top.seat, 'name', v_top.name, 'amount', v_back));
  end if;
end;
$$;

-- Share a pot between the winners, who come in order round the table from
-- the button: an odd chip goes to the first of them, as at a real table.
create or replace function poker.pay(p_table text, p_seats integer[], p_amount integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  v_n     integer := cardinality(p_seats);
  v_share integer;
  v_odd   integer;
  i       integer;
begin
  v_share := p_amount / v_n;
  v_odd := p_amount % v_n;
  for i in 1..v_n loop
    update public.poker_seats
       set stack = stack + v_share + case when i <= v_odd then 1 else 0 end
     where table_id = p_table and seat = p_seats[i];
  end loop;
end;
$$;

-- The hand is over and the pot has been paid out: clear the bets and leave
-- the result on screen until the next deal -- after the table's pause when
-- dealing is automatic, or whenever the host deals. p_reveal is the extra
-- time phones need to show a run-out a street at a time.
drop function if exists poker.finish(text, jsonb, integer);
create or replace function poker.finish(p_table text, p_result jsonb, p_reveal integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  update public.poker_seats
     set street_bet = 0, hand_bet = 0, acted_level = null
   where table_id = p_table;
  update public.poker_tables
     set phase = 'showdown',
         to_act = null,
         deadline = null,
         current_bet = 0,
         last_result = p_result,
         -- An ending game still waits out the result before closing.
         next_hand_at = case when end_requested or (auto_deal and not paused)
                             then now() + make_interval(secs => deal_delay + p_reveal) end
   where id = p_table;
end;
$$;

-- What would have come: once a hand has ended with everyone but one folded
-- before the river, deal out the rest of the board from the cards nobody
-- has seen. The pot is already paid, so it changes nothing; it's drawn
-- only now, so nobody could have known it. p_by is whoever asked (null
-- when the table always shows it). Returns whether there was anything new.
create or replace function poker.rabbit(p_table text, p_by text)
returns boolean
language plpgsql
volatile
set search_path = public
as $$
declare
  t      public.poker_tables;
  v_card integer;
  i      integer;
begin
  select * into t from public.poker_tables where id = p_table;
  if t.phase <> 'showdown' or t.last_result->'uncontested' is null
     or cardinality(t.board) >= 5 or cardinality(t.rabbit_cards) > 0 then
    return false;
  end if;
  for i in 1..(5 - cardinality(t.board)) loop
    v_card := poker.deal_card(p_table, null);
    update public.poker_tables set rabbit_cards = rabbit_cards || v_card where id = p_table;
  end loop;
  update public.poker_tables
     set last_result = jsonb_set(last_result, '{rabbit}', to_jsonb(rabbit_cards))
   where id = p_table;
  perform poker.log(p_table, jsonb_build_object(
    'k', 'rabbit', 'name', p_by,
    'cards', (select to_jsonb(rabbit_cards) from public.poker_tables where id = p_table)));
  return true;
end;
$$;

-- Everyone else folded.
create or replace function poker.award_uncontested(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t      public.poker_tables;
  v_win  record;
  v_pot  integer;
begin
  select * into t from public.poker_tables where id = p_table;
  select seat, name into v_win
    from public.poker_seats
   where table_id = p_table and in_hand and not folded
   limit 1;
  select coalesce(sum(hand_bet), 0) into v_pot from public.poker_seats where table_id = p_table;

  if v_pot > 0 then
    update public.poker_seats set stack = stack + v_pot where table_id = p_table and seat = v_win.seat;
    perform poker.log(p_table, jsonb_build_object(
      'k', 'win', 'seats', jsonb_build_array(v_win.seat), 'names', jsonb_build_array(v_win.name),
      'amount', v_pot, 'hand', null));
  else
    -- A walk: everyone folded to a single blind, which has already gone
    -- back to its owner as an uncalled bet. There's no pot to win.
    perform poker.log(p_table, jsonb_build_object('k', 'walk', 'seat', v_win.seat, 'name', v_win.name));
  end if;

  perform poker.finish(p_table, jsonb_build_object(
    'handNo', t.hand_no,
    'board', to_jsonb(t.board),
    'board2', '[]'::jsonb,
    'twice', false,
    'shown', '[]'::jsonb,
    'runoutFrom', null,
    'uncontested', jsonb_build_object('seat', v_win.seat, 'name', v_win.name),
    'pots', case when v_pot > 0 then jsonb_build_array(jsonb_build_object(
      'amount', v_pot,
      'seats', jsonb_build_array(v_win.seat),
      'names', jsonb_build_array(v_win.name),
      'hand', null,
      'run', null)) else '[]'::jsonb end
    -- A table that always shows the rest of the board keeps the result up a
    -- little longer, for the cards to turn over.
  ), case when t.rabbit_hunt = 'always' and cardinality(t.board) < 5 then 2 else 0 end);
  if t.rabbit_hunt = 'always' then
    perform poker.rabbit(p_table, null);
  end if;
end;
$$;

-- Two or more hands left at the end: show them and pay every pot.
--
-- Pots are built in layers. Each layer is what everyone put in up to the
-- next live player's total stake, and only players who put in at least that
-- much can win it -- which is all a side pot is. Chips that folded players
-- put in above every live stake go in the top layer: only the players who
-- matched the most can win them, never someone all-in for less.
--
-- Run twice, every layer is split down the middle and each half goes to the
-- best hand on its own board. An odd chip goes with the first run.
create or replace function poker.showdown(p_table text, p_runout_from integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t          public.poker_tables;
  v_twice    boolean;
  v_seats    integer[];
  v_scores   integer[];
  v_scores2  integer[];
  v_names    text[];
  v_bets     integer[];
  v_levels   integer[];
  v_level    integer;
  v_prev     integer := 0;
  v_amount   integer;
  v_part     integer;
  v_run      integer;
  v_score    integer;
  v_best     integer;
  v_win      integer[];
  v_names_w  text[];
  v_pots     jsonb := '[]'::jsonb;
  v_shown    jsonb := '[]'::jsonb;
  v_left     integer;
  v_cards    jsonb;
  v_reveal   integer := 0;
  i          integer;
  j          integer;
begin
  select * into t from public.poker_tables where id = p_table;
  v_twice := cardinality(t.board2) = 5;

  -- Every live hand, scored once per board, in order from the first seat
  -- after the button: that order decides who gets an odd chip.
  select array_agg(seat order by o),
         array_agg(poker.score(hole || t.board) order by o),
         array_agg(case when v_twice then poker.score(hole || t.board2) end order by o),
         array_agg(name order by o),
         array_agg(hand_bet order by o)
    into v_seats, v_scores, v_scores2, v_names, v_bets
    from (select seat, hole, name, hand_bet,
                 ((seat - t.button - 1) % t.max_seats + t.max_seats) % t.max_seats as o
            from public.poker_seats
           where table_id = p_table and in_hand and not folded) q;

  for i in 1..cardinality(v_seats) loop
    select to_jsonb(hole) into v_cards from public.poker_seats where table_id = p_table and seat = v_seats[i];
    v_shown := v_shown || jsonb_build_object(
      'seat', v_seats[i], 'name', v_names[i], 'cards', v_cards,
      'hand', poker.describe(v_scores[i]),
      'hand2', case when v_twice then poker.describe(v_scores2[i]) end);
    perform poker.log(p_table, jsonb_build_object(
      'k', 'show', 'seat', v_seats[i], 'name', v_names[i], 'cards', v_cards,
      'hand', poker.describe(v_scores[i]),
      'hand2', case when v_twice then poker.describe(v_scores2[i]) end));
  end loop;

  select coalesce(array_agg(x order by x), '{}') into v_levels
    from (select distinct x from unnest(v_bets) x where x > 0) q;

  for j in 1..cardinality(v_levels) loop
    v_level := v_levels[j];
    if j < cardinality(v_levels) then
      select coalesce(sum(least(hand_bet, v_level) - least(hand_bet, v_prev)), 0) into v_amount
        from public.poker_seats where table_id = p_table;
    else
      -- The top layer: everything from here up, dead money included.
      select coalesce(sum(hand_bet - least(hand_bet, v_prev)), 0) into v_amount
        from public.poker_seats where table_id = p_table;
    end if;

    if v_amount > 0 then
      for v_run in 1..(case when v_twice then 2 else 1 end) loop
        v_part := case when not v_twice then v_amount
                       when v_run = 1 then v_amount - v_amount / 2
                       else v_amount / 2 end;
        continue when v_part = 0;

        v_best := null;
        for i in 1..cardinality(v_seats) loop
          v_score := case when v_run = 1 then v_scores[i] else v_scores2[i] end;
          if v_bets[i] >= v_level and (v_best is null or v_score > v_best) then
            v_best := v_score;
          end if;
        end loop;

        v_win := '{}';
        v_names_w := '{}';
        for i in 1..cardinality(v_seats) loop
          v_score := case when v_run = 1 then v_scores[i] else v_scores2[i] end;
          if v_bets[i] >= v_level and v_score = v_best then
            v_win := v_win || v_seats[i];
            v_names_w := v_names_w || v_names[i];
          end if;
        end loop;

        perform poker.pay(p_table, v_win, v_part);
        v_pots := v_pots || jsonb_build_object(
          'amount', v_part, 'seats', to_jsonb(v_win), 'names', to_jsonb(v_names_w),
          'hand', poker.describe(v_best), 'run', case when v_twice then v_run end);
        perform poker.log(p_table, jsonb_build_object(
          'k', 'win', 'seats', to_jsonb(v_win), 'names', to_jsonb(v_names_w), 'amount', v_part,
          'hand', poker.describe(v_best), 'run', case when v_twice then v_run end));
      end loop;
    end if;

    v_prev := v_level;
  end loop;

  -- The top layer took everything above the one below it, so nothing is
  -- left over -- unless there were no layers because no live player had put
  -- anything in, which the blinds rule out. Even then no chip may vanish:
  -- it goes to the best hand on the first board.
  v_left := 0;
  if cardinality(v_levels) = 0 then
    select coalesce(sum(hand_bet), 0) into v_left from public.poker_seats where table_id = p_table;
  end if;
  if v_left > 0 then
    v_best := null;
    for i in 1..cardinality(v_seats) loop
      if v_best is null or v_scores[i] > v_best then
        v_best := v_scores[i];
      end if;
    end loop;
    v_win := '{}';
    v_names_w := '{}';
    for i in 1..cardinality(v_seats) loop
      if v_scores[i] = v_best then
        v_win := v_win || v_seats[i];
        v_names_w := v_names_w || v_names[i];
      end if;
    end loop;
    perform poker.pay(p_table, v_win, v_left);
    v_pots := v_pots || jsonb_build_object(
      'amount', v_left, 'seats', to_jsonb(v_win), 'names', to_jsonb(v_names_w),
      'hand', poker.describe(v_best), 'run', null);
  end if;

  -- A run-out is revealed a street a second on the phones (each board in
  -- turn), so the result stays up that much longer.
  if p_runout_from is not null then
    v_reveal := (case p_runout_from when 0 then 3 when 3 then 2 else 1 end)
              * (case when v_twice then 2 else 1 end) + 1;
  end if;

  perform poker.finish(p_table, jsonb_build_object(
    'handNo', t.hand_no,
    'board', to_jsonb(t.board),
    'board2', to_jsonb(t.board2),
    'twice', v_twice,
    'shown', v_shown,
    'runoutFrom', p_runout_from,
    'pots', v_pots
  ), v_reveal);
end;
$$;

-- Deal the rest of the board when nobody is left to bet: once, or twice,
-- the second run onto its own board from the cards still in the deck. Then
-- show the hands down.
create or replace function poker.run_out(p_table text, p_twice boolean)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  v_start   integer[];
  v_board   integer[];
  v_card    integer;
  v_deal    integer;
  v_street  text;
  i         integer;
begin
  select board into v_start from public.poker_tables where id = p_table;

  loop
    select board into v_board from public.poker_tables where id = p_table;
    exit when cardinality(v_board) >= 5;
    v_deal := case cardinality(v_board) when 0 then 3 else 1 end;
    v_street := case cardinality(v_board) when 0 then 'flop' when 3 then 'turn' else 'river' end;
    for i in 1..v_deal loop
      v_card := poker.deal_card(p_table, null);
      update public.poker_tables set board = board || v_card where id = p_table;
    end loop;
    perform poker.log(p_table, jsonb_build_object(
      'k', 'board', 'street', v_street,
      'cards', (select to_jsonb(board) from public.poker_tables where id = p_table)));
  end loop;

  if p_twice then
    update public.poker_tables set board2 = v_start where id = p_table;
    for i in 1..(5 - cardinality(v_start)) loop
      v_card := poker.deal_card(p_table, null);
      update public.poker_tables set board2 = board2 || v_card where id = p_table;
    end loop;
    perform poker.log(p_table, jsonb_build_object(
      'k', 'board', 'street', 'river', 'run', 2,
      'cards', (select to_jsonb(board2) from public.poker_tables where id = p_table)));
  end if;

  update public.poker_tables set phase = 'river', deadline = null where id = p_table;
  perform poker.showdown(p_table, cardinality(v_start));
end;
$$;

-- Settle a run-it-twice decision: twice once everyone still in the hand has
-- said yes; once as soon as anyone says no, or when time is up.
create or replace function poker.decide(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t         public.poker_tables;
  v_no      integer;
  v_waiting integer;
begin
  select * into t from public.poker_tables where id = p_table;
  if t.phase <> 'decide' then
    return;
  end if;
  select count(*) filter (where rit_vote is false),
         count(*) filter (where rit_vote is null)
    into v_no, v_waiting
    from public.poker_seats
   where table_id = p_table and in_hand and not folded;

  if not t.run_twice or v_no > 0 or now() > t.deadline + interval '1 second' then
    perform poker.log(p_table, jsonb_build_object('k', 'once'));
    perform poker.run_out(p_table, false);
  elsif v_waiting = 0 then
    perform poker.log(p_table, jsonb_build_object('k', 'twice'));
    perform poker.run_out(p_table, true);
  end if;
end;
$$;

-- The betting round is over: return any uncalled bet, then deal the next
-- street -- or, when nobody is left who can bet, run out the board (after
-- asking whether to run it twice, if the table allows it).
create or replace function poker.settle_round(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t           public.poker_tables;
  v_live      integer;
  v_active    integer;
  v_next      integer;
  v_card      integer;
  v_deal      integer;
  v_street    text;
  i           integer;
begin
  perform poker.return_uncalled(p_table);

  select count(*) filter (where in_hand and not folded),
         count(*) filter (where in_hand and not folded and not all_in)
    into v_live, v_active
    from public.poker_seats where table_id = p_table;

  if v_live <= 1 then
    perform poker.award_uncontested(p_table);
    return;
  end if;

  -- A new round of betting: actions queued for the last one are spent.
  update public.poker_seats
     set street_bet = 0, acted_level = null, pre_action = null, pre_amount = null
   where table_id = p_table;
  update public.poker_tables
     set current_bet = 0,
         min_raise = case when any_raise then 1 else big_blind end,
         to_act = null,
         deadline = null
   where id = p_table;

  select * into t from public.poker_tables where id = p_table;
  if t.phase = 'river' then
    perform poker.showdown(p_table, null);
    return;
  end if;

  if v_active < 2 then
    if t.run_twice then
      -- Everyone still in has to agree. Anyone sitting out can't say yes.
      update public.poker_seats
         set rit_vote = case when sitting_out then false end
       where table_id = p_table and in_hand and not folded;
      update public.poker_tables
         set phase = 'decide', deadline = now() + interval '15 seconds'
       where id = p_table;
      perform poker.log(p_table, jsonb_build_object('k', 'decide'));
      perform poker.decide(p_table);
    else
      perform poker.run_out(p_table, false);
    end if;
    return;
  end if;

  -- Deal the next street and open its betting.
  v_deal := case t.phase when 'preflop' then 3 else 1 end;
  v_street := case t.phase when 'preflop' then 'flop' when 'flop' then 'turn' else 'river' end;
  for i in 1..v_deal loop
    v_card := poker.deal_card(p_table, null);
    update public.poker_tables set board = board || v_card where id = p_table;
  end loop;
  update public.poker_tables set phase = v_street where id = p_table;
  perform poker.log(p_table, jsonb_build_object(
    'k', 'board', 'street', v_street,
    'cards', (select to_jsonb(board) from public.poker_tables where id = p_table)));

  v_next := poker.next_actor(p_table, t.button);
  if v_next is null then
    -- Two players who can still bet always leave someone to act; but should
    -- that ever fail, move on rather than leave the hand stuck.
    perform poker.settle_round(p_table);
  else
    perform poker.give_turn(p_table, v_next);
  end if;
end;
$$;


-- Pass the turn to a seat. Their clock starts now -- unless the table has
-- no time limit -- and any clock the host called on the last player is gone.
create or replace function poker.give_turn(p_table text, p_seat integer)
returns void
language sql
volatile
set search_path = public
as $$
  update public.poker_tables
     set to_act = p_seat,
         deadline = case when turn_seconds > 0 then now() + make_interval(secs => turn_seconds) end,
         turn_started = now(),
         clock_called = false
   where id = p_table;
$$;


-- Whatever just happened, move the hand on: to the next player, the next
-- street, or the end.
create or replace function poker.after_action(p_table text, p_seat integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  v_live integer;
  v_next integer;
begin
  select count(*) into v_live
    from public.poker_seats where table_id = p_table and in_hand and not folded;
  if v_live <= 1 then
    perform poker.return_uncalled(p_table);
    perform poker.award_uncontested(p_table);
    return;
  end if;

  v_next := poker.next_actor(p_table, p_seat);
  if v_next is null then
    perform poker.settle_round(p_table);
  else
    perform poker.give_turn(p_table, v_next);
  end if;
end;
$$;

-- One action by the player whose turn it is. Raises carry the amount they
-- raise *to*: their whole bet for the round, not the increase.
create or replace function poker.apply(p_table text, p_seat integer, p_action text, p_amount integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t         public.poker_tables;
  s         public.poker_seats;
  v_to_call integer;
  v_max     integer;
  v_min     integer;
  v_put     integer;
begin
  select * into t from public.poker_tables where id = p_table;
  if t.phase not in ('preflop', 'flop', 'turn', 'river') or t.to_act is distinct from p_seat then
    raise exception 'It''s not your turn';
  end if;
  select * into s from public.poker_seats where table_id = p_table and seat = p_seat;
  v_to_call := poker.to_call(p_table, p_seat);

  if p_action = 'fold' then
    update public.poker_seats set folded = true where table_id = p_table and seat = p_seat;
    perform poker.log(p_table, jsonb_build_object('k', 'fold', 'seat', p_seat, 'name', s.name));

  elsif p_action = 'check' then
    if v_to_call > 0 then
      raise exception 'You can''t check: there''s a bet to call';
    end if;
    update public.poker_seats set acted_level = t.current_bet where table_id = p_table and seat = p_seat;
    perform poker.log(p_table, jsonb_build_object('k', 'check', 'seat', p_seat, 'name', s.name));

  elsif p_action = 'call' then
    if v_to_call = 0 then
      raise exception 'There''s nothing to call';
    end if;
    -- The phone says what it showed the player; if the bet has moved since,
    -- they must see the new amount before putting chips in.
    if p_amount is not null and p_amount <> v_to_call then
      raise exception 'The bet changed. Check the new amount and try again.';
    end if;
    update public.poker_seats
       set stack = stack - v_to_call,
           street_bet = street_bet + v_to_call,
           hand_bet = hand_bet + v_to_call,
           all_in = (stack - v_to_call = 0),
           acted_level = t.current_bet
     where table_id = p_table and seat = p_seat;
    perform poker.log(p_table, jsonb_build_object(
      'k', 'call', 'seat', p_seat, 'name', s.name, 'amount', v_to_call, 'allIn', s.stack = v_to_call));

  elsif p_action = 'raise' then
    if not poker.can_raise(p_table, p_seat) then
      raise exception 'You can''t raise right now';
    end if;
    v_max := s.street_bet + s.stack;
    -- Short of a full raise, the only raise allowed is all-in.
    v_min := least(t.current_bet + t.min_raise, v_max);
    if p_amount is null or p_amount < v_min or p_amount > v_max then
      raise exception 'That raise isn''t allowed. Pick an amount in the range shown.';
    end if;
    v_put := p_amount - s.street_bet;
    update public.poker_seats
       set stack = stack - v_put,
           street_bet = p_amount,
           hand_bet = hand_bet + v_put,
           all_in = (stack - v_put = 0),
           acted_level = p_amount
     where table_id = p_table and seat = p_seat;
    -- Only a full raise resets the size the next one has to beat. Where any
    -- size goes, every raise is a full one and the next can be any size too.
    update public.poker_tables
       set current_bet = p_amount,
           min_raise = case when any_raise then 1
                            else greatest(min_raise, p_amount - t.current_bet) end
     where id = p_table;
    perform poker.log(p_table, jsonb_build_object(
      'k', case when t.current_bet = 0 then 'bet' else 'raise' end,
      'seat', p_seat, 'name', s.name, 'amount', p_amount, 'allIn', v_put = s.stack));

  else
    raise exception 'Unknown action %', p_action;
  end if;

  perform poker.after_action(p_table, p_seat);
end;
$$;

-- Deal the next hand, if at least two players can play.
create or replace function poker.start_hand(p_table text)
returns boolean
language plpgsql
volatile
set search_path = public
as $$
declare
  t        public.poker_tables;
  v_n      integer;
  v_button integer;
  v_sb     integer;
  v_bb     integer;
  v_next   integer;
  v_card   integer;
  v_round  integer;
  r        record;
begin
  -- Blinds, buy-in or raise rule the host changed during the last hand
  -- start now.
  update public.poker_tables
     set small_blind = coalesce((pending->>'smallBlind')::integer, small_blind),
         big_blind = coalesce((pending->>'bigBlind')::integer, big_blind),
         any_raise = coalesce((pending->>'anyRaise')::boolean, any_raise),
         buy_in = coalesce((pending->>'buyIn')::integer, buy_in),
         pending = null
   where id = p_table and pending is not null;
  select * into t from public.poker_tables where id = p_table;

  -- People who left during the last hand were paid out then; free their
  -- seats. (Anything that has landed in front of them since is theirs too,
  -- though as a folded hand there shouldn't be any.)
  update public.poker_entries e
     set cashed_out = e.cashed_out + x.total
    from (select player_id, sum(stack) as total
            from public.poker_seats
           where table_id = p_table and leaving and stack > 0
           group by player_id) x
   where e.table_id = p_table and e.player_id = x.player_id;
  delete from public.poker_seats where table_id = p_table and leaving;

  update public.poker_seats
     set in_hand = (not sitting_out and stack > 0),
         folded = false, all_in = false,
         street_bet = 0, hand_bet = 0, acted_level = null, hole = null, rit_vote = null,
         pre_action = null, pre_amount = null
   where table_id = p_table;

  select count(*) into v_n from public.poker_seats where table_id = p_table and in_hand;
  if v_n < 2 then
    update public.poker_seats set in_hand = false where table_id = p_table;
    update public.poker_tables
       set phase = 'waiting', to_act = null, deadline = null, next_hand_at = null,
           current_bet = 0, board = '{}', board2 = '{}', rabbit_cards = '{}'
     where id = p_table;
    return false;
  end if;

  if t.button is null then
    select seat into v_button
      from public.poker_seats where table_id = p_table and in_hand
     order by seat offset poker.rand(v_n) limit 1;
  else
    v_button := poker.next_in_hand(p_table, t.button);
  end if;
  if t.small_blind = 0 then
    -- One blind only, posted by the player after the button -- heads-up too.
    v_sb := null;
    v_bb := poker.next_in_hand(p_table, v_button);
  else
    -- Heads-up, the button posts the small blind.
    if v_n = 2 then
      v_sb := v_button;
    else
      v_sb := poker.next_in_hand(p_table, v_button);
    end if;
    v_bb := poker.next_in_hand(p_table, v_sb);
  end if;

  update public.poker_tables
     set hand_no = hand_no + 1,
         phase = 'preflop',
         button = v_button,
         board = '{}',
         board2 = '{}',
         rabbit_cards = '{}',
         current_bet = big_blind,
         min_raise = case when any_raise then 1 else big_blind end,
         to_act = null,
         deadline = null,
         next_hand_at = null,
         last_result = null,
         sb_seat = v_sb,
         bb_seat = v_bb,
         started_at = coalesce(started_at, now())
   where id = p_table;

  -- Keep the log to the last few hundred lines.
  delete from public.poker_events
   where table_id = p_table
     and id < (select min(id) from (select id from public.poker_events
                                     where table_id = p_table order by id desc limit 300) q);

  perform poker.log(p_table, jsonb_build_object(
    'k', 'hand', 'seat', v_button,
    'name', (select name from public.poker_seats where table_id = p_table and seat = v_button)));
  if v_sb is not null then
    perform poker.post(p_table, v_sb, t.small_blind, 'sb');
  end if;
  perform poker.post(p_table, v_bb, t.big_blind, 'bb');

  for v_round in 1..2 loop
    for r in
      select seat from public.poker_seats
       where table_id = p_table and in_hand
       order by ((seat - v_button - 1) % t.max_seats + t.max_seats) % t.max_seats
    loop
      v_card := poker.deal_card(p_table, r.seat);
      update public.poker_seats
         set hole = coalesce(hole, '{}') || v_card
       where table_id = p_table and seat = r.seat;
    end loop;
  end loop;

  v_next := poker.next_actor(p_table, v_bb);
  if v_next is null then
    -- The blinds put everyone all-in.
    perform poker.settle_round(p_table);
  else
    perform poker.give_turn(p_table, v_next);
  end if;
  return true;
end;
$$;

-- Close the table and pay everyone out. A hand cut short is called off, with
-- everyone getting back what they'd put into it.
create or replace function poker.close(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  t public.poker_tables;
begin
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is not null then
    return;
  end if;

  if poker.in_play(t.phase) then
    update public.poker_seats set stack = stack + hand_bet, street_bet = 0, hand_bet = 0 where table_id = p_table;
    perform poker.log(p_table, jsonb_build_object('k', 'void'));
  end if;

  -- Summed per person: someone who left mid-hand and sat straight back down
  -- has two rows.
  update public.poker_entries e
     set cashed_out = e.cashed_out + x.total
    from (select player_id, sum(stack) as total
            from public.poker_seats where table_id = p_table
           group by player_id) x
   where e.table_id = p_table and e.player_id = x.player_id;

  delete from public.poker_seats where table_id = p_table;
  update public.poker_tables
     set closed_at = now(), phase = 'closed', to_act = null, deadline = null,
         next_hand_at = null, end_requested = false, current_bet = 0
   where id = p_table;
  perform poker.log(p_table, jsonb_build_object('k', 'closed'));
end;
$$;

-- Between hands, with dealing automatic and not paused, line up the next
-- deal in p_secs -- if it isn't lined up already and two players can play.
-- Tables where the host deals never get one: they wait for the host.
create or replace function poker.schedule_next(p_table text, p_secs integer)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  update public.poker_tables t
     set next_hand_at = now() + make_interval(secs => p_secs)
   where t.id = p_table
     and t.phase in ('waiting', 'showdown')
     and t.next_hand_at is null
     and t.closed_at is null
     and t.auto_deal
     and not t.paused
     and (select count(*) from public.poker_seats s
           where s.table_id = p_table and not s.sitting_out and not s.leaving and s.stack > 0) >= 2;
end;
$$;

-- Someone sat down, came back or bought in: deal soon if that makes a game.
create or replace function poker.wake(p_table text)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  perform poker.schedule_next(p_table, 2);
end;
$$;

-- Catch the table up with the clock: act for anyone whose time has run out
-- or who is sitting out, deal the next hand when it's due, and close the
-- table once a requested end comes round. There is no server-side timer;
-- every call from any phone at the table runs this first, so the game moves
-- on as long as someone is watching. Returns whether anything changed.
create or replace function poker.tick(p_table text)
returns boolean
language plpgsql
volatile
set search_path = public
as $$
declare
  t         public.poker_tables;
  s         public.poker_seats;
  v_changed boolean := false;
  v_steps   integer := 0;
  v_next    integer;
  v_call    integer;
  v_pre     text;
begin
  loop
    v_steps := v_steps + 1;
    exit when v_steps > 100;
    select * into t from public.poker_tables where id = p_table;
    exit when t.closed_at is not null;

    if t.phase in ('preflop', 'flop', 'turn', 'river') then
      if t.to_act is null then
        exit;
      end if;
      select * into s from public.poker_seats where table_id = p_table and seat = t.to_act;
      if not found then
        -- Their seat has gone. It can't, but if it did the game must not stall.
        v_next := poker.next_actor(p_table, t.to_act);
        if v_next is null then
          perform poker.settle_round(p_table);
        else
          perform poker.give_turn(p_table, v_next);
        end if;
        v_changed := true;
        continue;
      end if;

      -- An action they queued up plays the moment their turn comes, if it
      -- still means what it did when they chose it; if the bet has moved
      -- past it, it's dropped and they decide for themselves.
      if s.pre_action is not null and not s.sitting_out then
        v_call := poker.to_call(p_table, s.seat);
        v_pre := case s.pre_action
                   when 'checkfold' then case when v_call = 0 then 'check' else 'fold' end
                   when 'check' then case when v_call = 0 then 'check' end
                   when 'call' then case when v_call = 0 then 'check' when v_call = s.pre_amount then 'call' end
                   when 'callany' then case when v_call = 0 then 'check' else 'call' end
                 end;
        update public.poker_seats set pre_action = null, pre_amount = null
         where table_id = p_table and seat = s.seat;
        v_changed := true;
        if v_pre is not null then
          perform poker.apply(p_table, s.seat, v_pre, null);
          continue;
        end if;
      end if;

      -- A couple of seconds' grace past the clock on screen, for the network.
      if s.sitting_out or now() > t.deadline + interval '2 seconds' then
        if not s.sitting_out then
          update public.poker_seats set sitting_out = true where table_id = p_table and seat = s.seat;
          perform poker.log(p_table, jsonb_build_object('k', 'timeout', 'seat', s.seat, 'name', s.name));
        end if;
        perform poker.apply(
          p_table, s.seat,
          case when poker.to_call(p_table, s.seat) = 0 then 'check' else 'fold' end,
          null);
        v_changed := true;
        continue;
      end if;
      exit;

    elsif t.phase = 'decide' then
      -- Everyone all-in, choosing how to run it: settled once all have
      -- answered, anyone says no, or the time is up.
      perform poker.decide(p_table);
      if (select phase from public.poker_tables where id = p_table) <> 'decide' then
        v_changed := true;
        continue;
      end if;
      exit;

    elsif t.phase in ('showdown', 'waiting') then
      if t.end_requested and (t.next_hand_at is null or t.next_hand_at <= now()) then
        perform poker.close(p_table);
        return true;
      end if;
      if t.next_hand_at is not null and t.next_hand_at <= now() then
        perform poker.start_hand(p_table);
        v_changed := true;
        continue;
      end if;
      exit;

    else
      exit;
    end if;
  end loop;
  return v_changed;
end;
$$;

-- --------------------------------------------------------------------------
-- The host and the house rules
-- --------------------------------------------------------------------------

-- Whether the caller hosts the table: the phone that opened it (by its host
-- token), or the host player sitting at the table, on whatever phone.
create or replace function poker.is_host(p_table text, p_token text, p_host_token text)
returns boolean
language plpgsql
stable
set search_path = public
as $$
declare
  t public.poker_tables;
begin
  select * into t from public.poker_tables where id = p_table;
  if p_host_token is not null and t.host_token is not null and t.host_token = p_host_token then
    return true;
  end if;
  return p_token is not null and t.host_player_id is not null and exists (
    select 1 from public.poker_seats
     where table_id = p_table and token = p_token and not leaving and player_id = t.host_player_id);
end;
$$;

create or replace function poker.require_host(p_table text, p_token text, p_host_token text)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  if not poker.is_host(p_table, p_token, p_host_token) then
    raise exception 'Only the host can do that';
  end if;
  update public.poker_tables set host_seen = now() where id = p_table;
end;
$$;

-- The host hasn't been seen for a couple of minutes (or there isn't one),
-- so anyone at the table may take over rather than the game being stuck.
create or replace function poker.host_away(p_table text)
returns boolean
language sql
stable
set search_path = public
as $$
  select host_player_id is null or host_seen is null or host_seen < now() - interval '2 minutes'
    from public.poker_tables where id = p_table
$$;

-- A table's settings, as the app sends and shows them.
create or replace function poker.settings_of(p_table text)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
           'name', name, 'smallBlind', small_blind, 'bigBlind', big_blind, 'buyIn', buy_in,
           'maxSeats', max_seats, 'turnSeconds', turn_seconds, 'anyRaise', any_raise,
           'runTwice', run_twice, 'autoDeal', auto_deal, 'dealDelay', deal_delay,
           'rabbitHunt', rabbit_hunt)
    from public.poker_tables where id = p_table
$$;

-- Check a full set of settings and return them tidied, or say in words
-- what's wrong. A small blind of 0 means a single-blind game.
create or replace function poker.check_settings(p jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_name  text := btrim(coalesce(p->>'name', ''));
  v_small integer;
  v_big   integer;
  v_buy   integer;
  v_seats integer;
  v_turn  integer;
  v_delay integer;
  v_any   boolean;
  v_twice boolean;
  v_auto  boolean;
  -- An app from before 1.7 doesn't send it: never, as it was then.
  v_rabbit text := coalesce(p->>'rabbitHunt', 'never');
begin
  begin
    v_small := (p->>'smallBlind')::integer;
    v_big   := (p->>'bigBlind')::integer;
    v_buy   := (p->>'buyIn')::integer;
    v_seats := (p->>'maxSeats')::integer;
    v_turn  := (p->>'turnSeconds')::integer;
    v_delay := coalesce((p->>'dealDelay')::integer, 5);
    v_any   := coalesce((p->>'anyRaise')::boolean, false);
    v_twice := coalesce((p->>'runTwice')::boolean, true);
    v_auto  := coalesce((p->>'autoDeal')::boolean, true);
  exception when others then
    raise exception 'Those table settings don''t look right';
  end;
  if v_rabbit not in ('never', 'always', 'ask') then
    raise exception 'Those table settings don''t look right';
  end if;

  if v_name = '' or length(v_name) > 40 then
    raise exception 'Give the table a name of up to 40 characters';
  end if;
  if v_small is null or v_big is null or v_small < 0 or v_big < 1 or v_big < v_small or v_big > 10000000 then
    raise exception 'The blinds don''t look right: the big blind can''t be smaller than the small blind';
  end if;
  if v_buy is null or v_buy < v_big or v_buy > 100000000 then
    raise exception 'The buy-in has to be at least the big blind';
  end if;
  if v_seats is null or v_seats < 2 or v_seats > 9 then
    raise exception 'A table seats 2 to 9 players';
  end if;
  -- 0 is no limit.
  if v_turn is null or (v_turn <> 0 and (v_turn < 10 or v_turn > 300)) then
    raise exception 'The time to act has to be between 10 seconds and 5 minutes, or no limit';
  end if;
  if v_delay < 2 or v_delay > 60 then
    raise exception 'The pause between hands has to be between 2 and 60 seconds';
  end if;

  return jsonb_build_object(
    'name', v_name, 'smallBlind', v_small, 'bigBlind', v_big, 'buyIn', v_buy,
    'maxSeats', v_seats, 'turnSeconds', v_turn, 'anyRaise', v_any,
    'runTwice', v_twice, 'autoDeal', v_auto, 'dealDelay', v_delay,
    'rabbitHunt', v_rabbit);
end;
$$;

-- Everything a phone needs to draw the table, from one player's point of
-- view. Hole cards are only ever included for the player they belong to,
-- until they are turned over: when everyone is all-in, or at showdown.
drop function if exists poker.state(text, text);
create or replace function poker.state(p_table text, p_token text, p_host_token text default null)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  t          public.poker_tables;
  me         public.poker_seats;
  v_pot      integer;
  v_seats    jsonb;
  v_me       jsonb := null;
  v_log      jsonb;
  v_entries  jsonb;
  v_revealed jsonb := '[]'::jsonb;
  v_turn     boolean;
  v_to_call  integer;
  v_max      integer;
begin
  select * into t from public.poker_tables where id = p_table;
  if p_token is not null then
    select * into me from public.poker_seats where table_id = p_table and token = p_token and not leaving;
  end if;

  select coalesce(sum(hand_bet), 0) into v_pot from public.poker_seats where table_id = p_table;

  select coalesce(jsonb_agg(jsonb_build_object(
           'seat', s.seat, 'name', s.name, 'playerId', s.player_id,
           'stack', s.stack, 'bet', s.street_bet,
           'inHand', s.in_hand, 'folded', s.folded, 'allIn', s.all_in,
           'sittingOut', s.sitting_out, 'leaving', s.leaving,
           'lastSeen', poker.ms(s.last_seen),
           'ritVote', case when t.phase = 'decide' and s.in_hand and not s.folded then s.rit_vote end,
           'isMe', coalesce(s.token = p_token and not s.leaving, false)
         ) order by s.seat), '[]'::jsonb)
    into v_seats
    from public.poker_seats s where s.table_id = p_table;

  -- All-in with the betting over: the hands are turned face up while the
  -- players decide how to run the board.
  if t.phase = 'decide' then
    select coalesce(jsonb_agg(jsonb_build_object('seat', seat, 'cards', to_jsonb(hole)) order by seat), '[]'::jsonb)
      into v_revealed
      from public.poker_seats where table_id = p_table and in_hand and not folded;
  end if;

  if me.seat is not null then
    v_turn := coalesce(t.to_act = me.seat, false) and t.phase in ('preflop', 'flop', 'turn', 'river');
    v_to_call := case when me.in_hand and not me.folded and not me.all_in
                      then poker.to_call(p_table, me.seat) else 0 end;
    v_max := me.street_bet + me.stack;
    v_me := jsonb_build_object(
      'seat', me.seat,
      'cards', to_jsonb(me.hole),
      'best', case when me.hole is not null and cardinality(t.board) >= 3
                   then poker.describe(poker.score(me.hole || t.board)) end,
      'isTurn', v_turn,
      -- Another minute, as often as they like, until the host calls the clock.
      'canExtend', v_turn and t.deadline is not null and not t.clock_called,
      'toCall', v_to_call,
      'canCheck', v_turn and v_to_call = 0,
      'canCall', v_turn and v_to_call > 0,
      'canRaise', v_turn and poker.can_raise(p_table, me.seat),
      'minRaiseTo', least(t.current_bet + t.min_raise, v_max),
      'maxRaiseTo', v_max,
      'canRebuy', not (me.in_hand and not me.folded and poker.in_play(t.phase)),
      'sittingOut', me.sitting_out,
      'canVote', t.phase = 'decide' and me.in_hand and not me.folded and me.rit_vote is null,
      'vote', case when t.phase = 'decide' then me.rit_vote end,
      'preAction', case when me.pre_action is not null
                        then jsonb_build_object('kind', me.pre_action, 'amount', me.pre_amount) end,
      -- After a hand, anyone dealt in whose cards weren't seen can turn them over.
      'canShow', t.phase = 'showdown' and me.in_hand and me.hole is not null and not coalesce((
        select bool_or((x->>'seat')::integer = me.seat)
          from jsonb_array_elements(coalesce(t.last_result->'shown', '[]'::jsonb)
                                    || coalesce(t.last_result->'flipped', '[]'::jsonb)) x), false),
      -- Everyone folded before the river, at a table that shows the rest of
      -- the board when asked: anyone sitting here can ask.
      'canRabbit', t.phase = 'showdown' and t.rabbit_hunt = 'ask' and t.last_result->'uncontested' is not null
                   and cardinality(t.board) < 5 and cardinality(t.rabbit_cards) = 0);
  end if;

  select coalesce(jsonb_agg(e.data || jsonb_build_object('id', e.id, 'handNo', e.hand_no, 'at', poker.ms(e.at))
                            order by e.id), '[]'::jsonb)
    into v_log
    from (select * from public.poker_events where table_id = p_table order by id desc limit 60) e;

  select coalesce(jsonb_agg(jsonb_build_object(
           'playerId', e.player_id, 'name', e.name,
           'boughtIn', e.bought_in, 'cashedOut', e.cashed_out,
           'stack', coalesce((select sum(s.stack) from public.poker_seats s
                               where s.table_id = p_table and s.player_id = e.player_id), 0)
         ) order by e.name), '[]'::jsonb)
    into v_entries
    from public.poker_entries e where e.table_id = p_table;

  return jsonb_build_object(
    'id', t.id, 'name', t.name,
    'smallBlind', t.small_blind, 'bigBlind', t.big_blind, 'buyIn', t.buy_in,
    'maxSeats', t.max_seats, 'turnSeconds', t.turn_seconds, 'createdBy', t.created_by,
    'anyRaise', t.any_raise, 'runTwice', t.run_twice, 'autoDeal', t.auto_deal,
    'dealDelay', t.deal_delay, 'paused', t.paused,
    -- What the host has set, including blinds waiting for the next hand.
    'settings', poker.settings_of(p_table) || coalesce(t.pending, '{}'::jsonb),
    'pending', t.pending,
    'host', jsonb_build_object('playerId', t.host_player_id, 'name', t.host_name, 'away', poker.host_away(p_table)),
    'isHost', poker.is_host(p_table, p_token, p_host_token),
    'createdAt', poker.ms(t.created_at), 'startedAt', poker.ms(t.started_at),
    'closedAt', poker.ms(t.closed_at), 'endRequested', t.end_requested,
    'handNo', t.hand_no, 'phase', t.phase, 'button', t.button,
    'board', to_jsonb(t.board), 'board2', to_jsonb(t.board2), 'pot', v_pot,
    'currentBet', t.current_bet, 'minRaise', t.min_raise,
    'toAct', t.to_act, 'deadline', poker.ms(t.deadline), 'nextHandAt', poker.ms(t.next_hand_at),
    'turnStarted', case when t.to_act is not null then poker.ms(t.turn_started) end,
    'clock', t.to_act is not null and t.clock_called,
    'sbSeat', t.sb_seat, 'bbSeat', t.bb_seat,
    'revealed', v_revealed,
    'lastResult', t.last_result, 'version', t.version, 'serverNow', poker.ms(now()),
    'seats', v_seats, 'me', v_me, 'log', v_log, 'entries', v_entries);
end;
$$;


-- The group password check every poker function starts with.
create or replace function poker.auth(p_group text, p_secret text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_id text;
begin
  select id into v_id from public.ledgers where id = upper(p_group) and secret = p_secret;
  if not found then
    raise exception 'invalid group name or password';
  end if;
  return v_id;
end;
$$;

-- Check the password and lock the table for the rest of the call, so two
-- phones acting at once are handled one after the other.
create or replace function poker.lock(p_group text, p_secret text, p_table text)
returns public.poker_tables
language plpgsql
volatile
set search_path = public
as $$
declare
  v_ledger text;
  t        public.poker_tables;
begin
  v_ledger := poker.auth(p_group, p_secret);
  select * into t from public.poker_tables where id = p_table and ledger_id = v_ledger for update;
  if not found then
    raise exception 'That table doesn''t exist any more';
  end if;
  return t;
end;
$$;

create or replace function poker.seat_of(p_table text, p_token text)
returns public.poker_seats
language plpgsql
stable
set search_path = public
as $$
declare
  s public.poker_seats;
begin
  select * into s from public.poker_seats
   where table_id = p_table and token = p_token and not leaving;
  if not found then
    raise exception 'You''re not sitting at this table';
  end if;
  return s;
end;
$$;

revoke all on all functions in schema poker from public;

-- --------------------------------------------------------------------------
-- The API the app calls
-- --------------------------------------------------------------------------

-- Functions whose arguments or result changed in 1.3. The old versions have
-- to go, or the API couldn't tell which one a call means.
drop function if exists public.poker_create(text, text, text, integer, integer, integer, integer, integer, text);
drop function if exists public.poker_view(text, text, text, text, bigint);
drop function if exists public.poker_end(text, text, text, boolean, text);

-- The group's open tables, and those that finished in the last month along
-- with their results.
create or replace function public.poker_list(p_group text, p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ledger text;
  r        record;
begin
  v_ledger := poker.auth(p_group, p_secret);

  -- A table nobody has touched for half a day is wound up and paid out.
  for r in
    select id from public.poker_tables
     where ledger_id = v_ledger and closed_at is null and updated_at < now() - interval '12 hours'
     for update skip locked
  loop
    perform poker.close(r.id);
    perform poker.bump(r.id);
  end loop;

  return jsonb_build_object(
    'serverNow', poker.ms(now()),
    'tables', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'name', t.name,
               'smallBlind', t.small_blind, 'bigBlind', t.big_blind, 'buyIn', t.buy_in,
               'maxSeats', t.max_seats, 'turnSeconds', t.turn_seconds, 'createdBy', t.created_by,
               'anyRaise', t.any_raise, 'runTwice', t.run_twice, 'autoDeal', t.auto_deal,
               'rabbitHunt', t.rabbit_hunt,
               'paused', t.paused, 'hostPlayerId', t.host_player_id, 'hostName', t.host_name,
               'createdAt', poker.ms(t.created_at), 'startedAt', poker.ms(t.started_at),
               'closedAt', poker.ms(t.closed_at), 'handNo', t.hand_no, 'phase', t.phase,
               'seated', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'seat', s.seat, 'name', s.name, 'playerId', s.player_id, 'stack', s.stack)
                        order by s.seat)
                   from public.poker_seats s where s.table_id = t.id and not s.leaving), '[]'::jsonb),
               'entries', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'playerId', e.player_id, 'name', e.name,
                          'boughtIn', e.bought_in, 'cashedOut', e.cashed_out)
                        order by e.name)
                   from public.poker_entries e where e.table_id = t.id), '[]'::jsonb)
             ) order by t.created_at desc)
        from public.poker_tables t
       where t.ledger_id = v_ledger
         and (t.closed_at is null or t.closed_at > now() - interval '30 days')
    ), '[]'::jsonb));
end;
$$;

-- Open a table. Whoever opens it hosts it: their phone gets a host token,
-- and they're also the host whenever they sit at it.
create or replace function public.poker_create(
  p_group text, p_secret text, p_settings jsonb, p_player_id text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ledger text;
  v_id     text;
  v_token  text := gen_random_uuid()::text;
  v_by     text := left(btrim(coalesce(p_name, '')), 40);
  v_pid    text := left(btrim(coalesce(p_player_id, '')), 80);
  s        jsonb;
begin
  v_ledger := poker.auth(p_group, p_secret);
  if v_by = '' or v_pid = '' then
    raise exception 'Choose who you are before starting a table';
  end if;
  s := poker.check_settings(p_settings);
  if (select count(*) from public.poker_tables where ledger_id = v_ledger and closed_at is null) >= 10 then
    raise exception 'Your group already has 10 tables open. End one before starting another.';
  end if;

  -- Old finished games have long since been recorded in the ledger.
  delete from public.poker_tables where ledger_id = v_ledger and closed_at < now() - interval '90 days';

  insert into public.poker_tables (
    ledger_id, name, small_blind, big_blind, buy_in, max_seats, turn_seconds,
    any_raise, run_twice, auto_deal, deal_delay, rabbit_hunt,
    created_by, host_player_id, host_name, host_token, host_seen)
  values (
    v_ledger, s->>'name', (s->>'smallBlind')::integer, (s->>'bigBlind')::integer,
    (s->>'buyIn')::integer, (s->>'maxSeats')::integer, (s->>'turnSeconds')::integer,
    (s->>'anyRaise')::boolean, (s->>'runTwice')::boolean, (s->>'autoDeal')::boolean,
    (s->>'dealDelay')::integer, s->>'rabbitHunt',
    v_by, v_pid, v_by, v_token, now())
  returning id into v_id;
  perform poker.log(v_id, jsonb_build_object('k', 'open', 'name', v_by));
  return jsonb_build_object('id', v_id, 'hostToken', v_token);
end;
$$;

-- What the table looks like now. Pass the version you already have and, if
-- nothing has changed, the answer is a few bytes rather than the whole table.
create or replace function public.poker_view(
  p_group text, p_secret text, p_table text,
  p_token text default null, p_known bigint default null, p_host_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t         public.poker_tables;
  v_changed boolean;
begin
  t := poker.lock(p_group, p_secret, p_table);
  v_changed := poker.tick(p_table);
  if v_changed then
    perform poker.bump(p_table);
  end if;
  if p_token is not null then
    update public.poker_seats
       set last_seen = now()
     where table_id = p_table and token = p_token and last_seen < now() - interval '5 seconds';
  end if;
  if poker.is_host(p_table, p_token, p_host_token) then
    update public.poker_tables
       set host_seen = now()
     where id = p_table and (host_seen is null or host_seen < now() - interval '5 seconds');
  end if;

  select * into t from public.poker_tables where id = p_table;
  if p_known is not null and p_known = t.version then
    -- Nothing has changed -- but whether the host is still around is a
    -- matter of time, not of anything happening.
    return jsonb_build_object('same', true, 'version', t.version, 'hostAway', poker.host_away(p_table));
  end if;
  return poker.state(p_table, p_token, p_host_token) || jsonb_build_object('ticked', v_changed);
end;
$$;

-- Sit down with one buy-in. Someone already sitting here under the same
-- player (on a phone that has gone quiet) gets their seat back instead.
create or replace function public.poker_sit(
  p_group text, p_secret text, p_table text,
  p_seat integer, p_player_id text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t       public.poker_tables;
  s       public.poker_seats;
  v_token text := gen_random_uuid()::text;
  v_name  text := left(btrim(coalesce(p_name, '')), 40);
  v_pid   text := left(btrim(coalesce(p_player_id, '')), 80);
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is not null then
    raise exception 'This game has ended';
  end if;
  if v_name = '' or v_pid = '' then
    raise exception 'Choose who you are before sitting down';
  end if;

  select * into s from public.poker_seats
   where table_id = p_table and player_id = v_pid and not leaving;
  if found then
    if s.in_hand and not s.folded and poker.in_play(t.phase) then
      raise exception 'You''re in a hand on another device. Finish it there, or wait for it to end.';
    end if;
    if s.last_seen > now() - interval '30 seconds' then
      raise exception 'You''re already sitting at this table on another device.';
    end if;
    update public.poker_seats
       set token = v_token, name = v_name, last_seen = now(), sitting_out = false
     where table_id = p_table and seat = s.seat;
    perform poker.log(p_table, jsonb_build_object('k', 'rejoin', 'seat', s.seat, 'name', v_name));
  else
    if p_seat is null or p_seat < 0 or p_seat >= t.max_seats then
      raise exception 'That seat doesn''t exist';
    end if;
    if exists (select 1 from public.poker_seats where table_id = p_table and seat = p_seat) then
      raise exception 'Someone''s already sitting there';
    end if;
    insert into public.poker_seats (table_id, seat, player_id, name, token, stack)
    values (p_table, p_seat, v_pid, v_name, v_token, t.buy_in);
    insert into public.poker_entries (table_id, player_id, name, bought_in)
    values (p_table, v_pid, v_name, t.buy_in)
    on conflict (table_id, player_id)
    do update set name = excluded.name,
                  bought_in = public.poker_entries.bought_in + excluded.bought_in;
    perform poker.log(p_table, jsonb_build_object('k', 'sit', 'seat', p_seat, 'name', v_name, 'amount', t.buy_in));
  end if;

  perform poker.wake(p_table);
  perform poker.bump(p_table);
  return jsonb_build_object('token', v_token, 'state', poker.state(p_table, v_token));
end;
$$;

-- Fold, check, call or raise. p_hand is the hand the phone was showing, so a
-- tap that lands after the hand has moved on is refused rather than counted
-- against the next one. For a call, p_amount is the amount the player saw.
create or replace function public.poker_act(
  p_group text, p_secret text, p_table text, p_token text,
  p_hand integer, p_action text, p_amount integer default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if t.hand_no is distinct from p_hand
     or t.to_act is distinct from s.seat
     or t.phase not in ('preflop', 'flop', 'turn', 'river') then
    raise exception 'It''s not your turn';
  end if;

  update public.poker_seats set last_seen = now() where table_id = p_table and seat = s.seat;
  perform poker.apply(p_table, s.seat, p_action, p_amount);
  -- The next player may be sitting out, in which case they act at once.
  perform poker.tick(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- Another buy-in, once you're out of the hand in play.
create or replace function public.poker_rebuy(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if s.in_hand and not s.folded and poker.in_play(t.phase) then
    raise exception 'You can add chips once you''re out of this hand';
  end if;

  update public.poker_seats set stack = stack + t.buy_in where table_id = p_table and seat = s.seat;
  update public.poker_entries set bought_in = bought_in + t.buy_in
   where table_id = p_table and player_id = s.player_id;
  perform poker.log(p_table, jsonb_build_object('k', 'rebuy', 'seat', s.seat, 'name', s.name, 'amount', t.buy_in));

  perform poker.wake(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- Sit out (skipped when the cards are dealt, and checked or folded if still
-- in the hand in play), or come back.
create or replace function public.poker_sit_out(p_group text, p_secret text, p_table text, p_token text, p_out boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);

  if s.sitting_out is distinct from p_out then
    update public.poker_seats set sitting_out = p_out, last_seen = now() where table_id = p_table and seat = s.seat;
    perform poker.log(p_table, jsonb_build_object('k', case when p_out then 'sitout' else 'back' end, 'seat', s.seat, 'name', s.name));
  end if;
  if not p_out then
    perform poker.wake(p_table);
  end if;
  perform poker.tick(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- Stand up and cash out. Mid-hand this folds you; what's left in front of
-- you is yours straight away. A host who leaves hands the table on.
create or replace function public.poker_leave(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t      public.poker_tables;
  s      public.poker_seats;
  v_heir record;
  v_live integer;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;

  if s.in_hand and not s.folded and poker.in_play(t.phase) then
    -- An all-in hand plays to the end whether or not anyone is watching it;
    -- folding it on the way out would throw away a pot they might win.
    if s.all_in then
      raise exception 'You''re all-in. You can leave once this hand is over.';
    end if;
    if t.to_act = s.seat then
      perform poker.apply(p_table, s.seat, 'fold', null);
    else
      -- Folding out of turn. That can end the hand, by leaving one player
      -- in it, or end the betting round: if the bet the player to act faced
      -- can now only be matched by someone all-in for less, they have
      -- nothing left to answer. While all-in players are deciding how to run
      -- it, the rest may now all have said yes.
      update public.poker_seats set folded = true where table_id = p_table and seat = s.seat;
      perform poker.log(p_table, jsonb_build_object('k', 'fold', 'seat', s.seat, 'name', s.name));
      select count(*) into v_live from public.poker_seats where table_id = p_table and in_hand and not folded;
      if v_live <= 1 then
        perform poker.return_uncalled(p_table);
        perform poker.award_uncontested(p_table);
      elsif t.phase = 'decide' then
        perform poker.decide(p_table);
      elsif not poker.needs_action(p_table, t.to_act) then
        perform poker.after_action(p_table, t.to_act);
      end if;
    end if;
  end if;

  select * into s from public.poker_seats where table_id = p_table and seat = s.seat;
  update public.poker_entries set cashed_out = cashed_out + s.stack
   where table_id = p_table and player_id = s.player_id;
  perform poker.log(p_table, jsonb_build_object('k', 'leave', 'seat', s.seat, 'name', s.name, 'amount', s.stack));

  select * into t from public.poker_tables where id = p_table;
  if s.in_hand and poker.in_play(t.phase) then
    -- Their chips in the pot stay there until the hand is over.
    update public.poker_seats set stack = 0, leaving = true, sitting_out = true
     where table_id = p_table and seat = s.seat;
  else
    delete from public.poker_seats where table_id = p_table and seat = s.seat;
  end if;

  -- The host is going: the next player round the table takes over.
  if s.player_id = t.host_player_id then
    select player_id, name into v_heir
      from public.poker_seats
     where table_id = p_table and not leaving and player_id <> s.player_id
     order by ((seat - s.seat - 1) % t.max_seats + t.max_seats) % t.max_seats
     limit 1;
    if found then
      update public.poker_tables
         set host_player_id = v_heir.player_id, host_name = v_heir.name, host_token = null, host_seen = now()
       where id = p_table;
      perform poker.log(p_table, jsonb_build_object('k', 'host', 'name', v_heir.name));
    end if;
  end if;

  -- The last one out closes the table.
  if not exists (select 1 from public.poker_seats where table_id = p_table and not leaving) then
    perform poker.close(p_table);
  end if;

  perform poker.tick(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, null);
end;
$$;

-- The host ends the game once the hand in play is over (or straight away if
-- none is), paying everyone out -- or takes that back.
create or replace function public.poker_end(
  p_group text, p_secret text, p_table text, p_end boolean,
  p_token text default null, p_host_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  perform poker.require_host(p_table, p_token, p_host_token);
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is null and t.end_requested is distinct from p_end then
    update public.poker_tables set end_requested = p_end where id = p_table;
    if not p_end then
      -- The countdown to closing is over; a table the host deals goes back
      -- to waiting for them.
      update public.poker_tables set next_hand_at = null
       where id = p_table and phase in ('showdown', 'waiting') and (not auto_deal or paused);
    end if;
    perform poker.log(p_table, jsonb_build_object(
      'k', case when p_end then 'ending' else 'continuing' end, 'name', t.host_name));
    if p_end and not poker.in_play(t.phase) then
      -- Between hands there's nothing to wait for.
      perform poker.close(p_table);
    end if;
    perform poker.tick(p_table);
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token, p_host_token);
end;
$$;

-- The host changes the table's settings. Any subset can be sent. Blinds and
-- the raise rule wait for the next hand if one is being played; the rest
-- apply straight away.
create or replace function public.poker_settings(
  p_group text, p_secret text, p_table text,
  p_token text, p_host_token text, p_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t         public.poker_tables;
  v_now     jsonb;
  v_new     jsonb;
  v_changes jsonb := '{}'::jsonb;
  v_key     text;
  v_later   boolean;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  perform poker.require_host(p_table, p_token, p_host_token);
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is not null then
    raise exception 'This game has ended';
  end if;

  -- What's set now (blinds waiting for the next hand included), with the
  -- changes on top.
  v_now := poker.settings_of(p_table) || coalesce(t.pending, '{}'::jsonb);
  v_new := poker.check_settings(v_now || coalesce(p_settings, '{}'::jsonb));
  for v_key in select jsonb_object_keys(v_new) loop
    if v_new->v_key is distinct from v_now->v_key then
      v_changes := v_changes || jsonb_build_object(v_key, v_new->v_key);
    end if;
  end loop;

  if v_changes <> '{}'::jsonb then
    if exists (select 1 from public.poker_seats
                where table_id = p_table and seat >= (v_new->>'maxSeats')::integer) then
      raise exception 'Someone is sitting in a seat that would go. Make the table smaller once they''ve moved.';
    end if;

    -- Blinds and the raise rule shape how a hand is played: a hand in play
    -- finishes under the old ones. The buy-in goes with the blinds, so the
    -- two always fit each other (a new, smaller buy-in can't arrive while
    -- the old, bigger blind is still in force).
    v_later := poker.in_play(t.phase) and (
         (v_new->>'smallBlind')::integer <> t.small_blind
      or (v_new->>'bigBlind')::integer <> t.big_blind
      or (v_new->>'anyRaise')::boolean <> t.any_raise);

    update public.poker_tables
       set name = v_new->>'name',
           max_seats = (v_new->>'maxSeats')::integer,
           turn_seconds = (v_new->>'turnSeconds')::integer,
           run_twice = (v_new->>'runTwice')::boolean,
           auto_deal = (v_new->>'autoDeal')::boolean,
           deal_delay = (v_new->>'dealDelay')::integer,
           rabbit_hunt = v_new->>'rabbitHunt',
           small_blind = case when v_later then small_blind else (v_new->>'smallBlind')::integer end,
           big_blind = case when v_later then big_blind else (v_new->>'bigBlind')::integer end,
           any_raise = case when v_later then any_raise else (v_new->>'anyRaise')::boolean end,
           buy_in = case when v_later then buy_in else (v_new->>'buyIn')::integer end,
           pending = case when v_later then jsonb_build_object(
                       'smallBlind', v_new->'smallBlind', 'bigBlind', v_new->'bigBlind',
                       'anyRaise', v_new->'anyRaise', 'buyIn', v_new->'buyIn') end
     where id = p_table;

    -- A new time to act starts with the next turn, but switching the limit
    -- off or on reaches the player thinking now: off takes their clock
    -- away, on starts it. A clock the host has called stands either way.
    if t.phase in ('preflop', 'flop', 'turn', 'river') and t.to_act is not null and not t.clock_called
       and (v_new->>'turnSeconds')::integer <> t.turn_seconds
       and ((v_new->>'turnSeconds')::integer = 0 or t.turn_seconds = 0) then
      update public.poker_tables
         set deadline = case when turn_seconds > 0 then now() + make_interval(secs => turn_seconds) end
       where id = p_table;
    end if;

    -- Handing the deal to the host stops any countdown to the next hand;
    -- handing it back starts one.
    if (v_new->>'autoDeal')::boolean then
      perform poker.schedule_next(p_table, (v_new->>'dealDelay')::integer);
    else
      update public.poker_tables set next_hand_at = null
       where id = p_table and phase in ('showdown', 'waiting') and not end_requested;
    end if;

    perform poker.log(p_table, jsonb_build_object(
      'k', 'settings', 'name', t.host_name, 'changes', v_changes, 'later', v_later));
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token, p_host_token);
end;
$$;

-- The host pauses dealing (the hand in play finishes) or resumes it.
create or replace function public.poker_pause(
  p_group text, p_secret text, p_table text,
  p_token text, p_host_token text, p_paused boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  perform poker.require_host(p_table, p_token, p_host_token);
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is null and t.paused is distinct from p_paused then
    update public.poker_tables
       set paused = p_paused,
           next_hand_at = case when p_paused and not end_requested and phase in ('showdown', 'waiting')
                               then null else next_hand_at end
     where id = p_table;
    if not p_paused then
      perform poker.schedule_next(p_table, 3);
    end if;
    perform poker.log(p_table, jsonb_build_object(
      'k', case when p_paused then 'paused' else 'resumed' end, 'name', t.host_name));
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token, p_host_token);
end;
$$;

-- The host deals the next hand now, at a table where they deal every hand
-- (or to skip the wait at one that deals itself).
create or replace function public.poker_deal(
  p_group text, p_secret text, p_table text, p_token text, p_host_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  perform poker.require_host(p_table, p_token, p_host_token);
  select * into t from public.poker_tables where id = p_table;
  if t.closed_at is not null then
    raise exception 'This game has ended';
  end if;
  if poker.in_play(t.phase) then
    raise exception 'A hand is already being played';
  end if;
  if t.end_requested then
    raise exception 'You''re ending the game. Tap Keep playing first to deal another hand.';
  end if;
  if not poker.start_hand(p_table) then
    raise exception 'Two players with chips have to be sitting in to deal';
  end if;
  perform poker.tick(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, p_token, p_host_token);
end;
$$;

-- Answer "run it twice?" while everyone is all-in. Twice needs everyone
-- still in the hand to say yes; one no runs it once.
create or replace function public.poker_vote(
  p_group text, p_secret text, p_table text, p_token text, p_twice boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if t.phase <> 'decide' then
    raise exception 'There''s nothing to decide right now';
  end if;
  if not s.in_hand or s.folded then
    raise exception 'You''re not in this hand';
  end if;

  update public.poker_seats
     set rit_vote = coalesce(p_twice, false), last_seen = now()
   where table_id = p_table and seat = s.seat;
  perform poker.log(p_table, jsonb_build_object(
    'k', 'vote', 'seat', s.seat, 'name', s.name, 'twice', coalesce(p_twice, false)));
  perform poker.decide(p_table);
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- Someone at the table takes over as host, when the host has gone quiet for
-- a couple of minutes -- so a game can't be left with nobody to deal it,
-- change it or end it.
create or replace function public.poker_claim_host(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  if not poker.host_away(p_table) then
    raise exception 'The host is still here';
  end if;
  update public.poker_tables
     set host_player_id = s.player_id, host_name = s.name, host_token = null, host_seen = now()
   where id = p_table;
  perform poker.log(p_table, jsonb_build_object('k', 'host', 'name', s.name));
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- Queue what you'll do when your turn comes: 'checkfold', 'check', 'call'
-- (only the amount to call right now, p_amount, which must be what you were
-- shown) or 'callany'. Null clears it. It lasts for this round of betting.
create or replace function public.poker_pre_action(
  p_group text, p_secret text, p_table text, p_token text, p_action text, p_amount integer default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t      public.poker_tables;
  s      public.poker_seats;
  v_call integer;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;

  if p_action is null then
    update public.poker_seats set pre_action = null, pre_amount = null where table_id = p_table and seat = s.seat;
    return poker.state(p_table, p_token);
  end if;
  if p_action not in ('checkfold', 'check', 'call', 'callany') then
    raise exception 'Unknown action %', p_action;
  end if;
  if t.phase not in ('preflop', 'flop', 'turn', 'river') or not s.in_hand or s.folded or s.all_in then
    raise exception 'You can only line up an action while you''re in a hand';
  end if;
  if t.to_act = s.seat then
    raise exception 'It''s your turn: just act';
  end if;
  if p_action = 'call' then
    v_call := poker.to_call(p_table, s.seat);
    if v_call = 0 then
      raise exception 'There''s nothing to call';
    end if;
    if p_amount is distinct from v_call then
      raise exception 'The bet changed. Check the new amount and try again.';
    end if;
  end if;

  -- Private to this player, so nobody else's table needs redrawing.
  update public.poker_seats
     set pre_action = p_action, pre_amount = case when p_action = 'call' then p_amount end, last_seen = now()
   where table_id = p_table and seat = s.seat;
  return poker.state(p_table, p_token);
end;
$$;

-- After a hand, turn your cards over for everyone: a bluff that took the pot
-- without a call, or a hand you folded. They stay up until the next deal,
-- which waits a few seconds so people can see them.
create or replace function public.poker_show(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if t.phase <> 'showdown' or t.last_result is null then
    raise exception 'You can show your cards once the hand is over';
  end if;
  if not s.in_hand or s.hole is null then
    raise exception 'You weren''t dealt into that hand';
  end if;

  if not coalesce((
    select bool_or((x->>'seat')::integer = s.seat)
      from jsonb_array_elements(coalesce(t.last_result->'shown', '[]'::jsonb)
                                || coalesce(t.last_result->'flipped', '[]'::jsonb)) x), false) then
    update public.poker_tables
       set last_result = jsonb_set(
             last_result, '{flipped}',
             coalesce(last_result->'flipped', '[]'::jsonb)
               || jsonb_build_array(jsonb_build_object('seat', s.seat, 'name', s.name, 'cards', to_jsonb(s.hole)))),
           next_hand_at = case when next_hand_at is not null
                               then greatest(next_hand_at, now() + interval '3 seconds') end
     where id = p_table;
    perform poker.log(p_table, jsonb_build_object('k', 'flip', 'seat', s.seat, 'name', s.name, 'cards', to_jsonb(s.hole)));
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token);
end;
$$;

-- --------------------------------------------------------------------------
-- Added in 1.7: after everyone folds before the river, anyone sitting at a
-- table set to show the rest of the board "when a player asks" turns it
-- over for everyone. The next deal waits a few seconds so people can see.
-- --------------------------------------------------------------------------
create or replace function public.poker_rabbit(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if t.rabbit_hunt <> 'ask' and cardinality(t.rabbit_cards) = 0 then
    raise exception 'This table doesn''t show the rest of the board when asked';
  end if;
  -- A tap that lands just as the next hand is dealt.
  if poker.in_play(t.phase) then
    raise exception 'Too late: the next hand has started';
  end if;
  if t.phase <> 'showdown' or t.last_result->'uncontested' is null then
    raise exception 'The rest of the board is only shown after a hand everyone folded';
  end if;
  if cardinality(t.board) >= 5 then
    raise exception 'The whole board is already out';
  end if;

  -- Two people asking at once: the first one turns it over.
  if poker.rabbit(p_table, s.name) then
    update public.poker_tables
       set next_hand_at = case when next_hand_at is not null
                               then greatest(next_hand_at, now() + interval '4 seconds') end
     where id = p_table;
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token);
end;
$$;

-- --------------------------------------------------------------------------
-- More time: the player whose turn it is adds a minute to their clock, as
-- often as they like, until the host calls the clock on them.
-- --------------------------------------------------------------------------
create or replace function public.poker_extend(p_group text, p_secret text, p_table text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  s := poker.seat_of(p_table, p_token);
  select * into t from public.poker_tables where id = p_table;
  if t.phase not in ('preflop', 'flop', 'turn', 'river') or t.to_act is distinct from s.seat then
    raise exception 'You can only take more time on your own turn';
  end if;
  if t.clock_called then
    raise exception 'The host has called the clock: no more time this turn';
  end if;
  if t.deadline is null then
    raise exception 'There''s no time limit at this table';
  end if;

  update public.poker_tables set deadline = deadline + interval '1 minute' where id = p_table;
  perform poker.log(p_table, jsonb_build_object('k', 'extend', 'seat', s.seat, 'name', s.name));
  perform poker.bump(p_table);
  return poker.state(p_table, p_token);
end;
$$;

-- --------------------------------------------------------------------------
-- The host calls the clock on a player who has been thinking for a minute:
-- they have 30 seconds left (or less, if their own clock is shorter), and
-- can't take any more time. Running out does what it always does.
-- --------------------------------------------------------------------------
create or replace function public.poker_call_clock(
  p_group text, p_secret text, p_table text, p_token text, p_host_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.poker_tables;
  s public.poker_seats;
begin
  t := poker.lock(p_group, p_secret, p_table);
  perform poker.tick(p_table);
  perform poker.require_host(p_table, p_token, p_host_token);
  select * into t from public.poker_tables where id = p_table;
  if t.phase not in ('preflop', 'flop', 'turn', 'river') or t.to_act is null then
    raise exception 'Nobody is thinking right now';
  end if;
  -- Two taps, or two of the host's phones: once is enough.
  if not t.clock_called then
    if t.turn_started is not null and now() < t.turn_started + interval '1 minute' then
      raise exception 'Give them a minute to think first';
    end if;
    select * into s from public.poker_seats where table_id = p_table and seat = t.to_act;
    update public.poker_tables
       set clock_called = true,
           deadline = least(coalesce(deadline, 'infinity'::timestamptz), now() + interval '30 seconds')
     where id = p_table;
    perform poker.log(p_table, jsonb_build_object('k', 'clock', 'seat', s.seat, 'name', s.name, 'by', t.host_name));
    perform poker.bump(p_table);
  end if;
  return poker.state(p_table, p_token, p_host_token);
end;
$$;

-- --------------------------------------------------------------------------
-- Added in 1.6: delete a finished game -- the table and everything at it:
-- seats, results, hand history. Taking it out of the books (Sessions, the
-- leaderboard, the payments plan) is the app's half, in the group's ledger.
-- Anyone in the group may, as with any session; a game still being played
-- has to be ended first. Deleting one already gone is no error: two phones
-- can do it at once.
-- --------------------------------------------------------------------------
create or replace function public.poker_delete(p_group text, p_secret text, p_table text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ledger text;
  v_closed timestamptz;
begin
  v_ledger := poker.auth(p_group, p_secret);
  select closed_at into v_closed
    from public.poker_tables where id = p_table and ledger_id = v_ledger
     for update;
  if not found then
    return;
  end if;
  if v_closed is null then
    raise exception 'End the game before deleting it';
  end if;
  delete from public.poker_tables where id = p_table;
end;
$$;

revoke all on function public.poker_list(text, text) from public;
revoke all on function public.poker_create(text, text, jsonb, text, text) from public;
revoke all on function public.poker_view(text, text, text, text, bigint, text) from public;
revoke all on function public.poker_sit(text, text, text, integer, text, text) from public;
revoke all on function public.poker_act(text, text, text, text, integer, text, integer) from public;
revoke all on function public.poker_rebuy(text, text, text, text) from public;
revoke all on function public.poker_sit_out(text, text, text, text, boolean) from public;
revoke all on function public.poker_leave(text, text, text, text) from public;
revoke all on function public.poker_end(text, text, text, boolean, text, text) from public;
revoke all on function public.poker_settings(text, text, text, text, text, jsonb) from public;
revoke all on function public.poker_pause(text, text, text, text, text, boolean) from public;
revoke all on function public.poker_deal(text, text, text, text, text) from public;
revoke all on function public.poker_vote(text, text, text, text, boolean) from public;
revoke all on function public.poker_claim_host(text, text, text, text) from public;
revoke all on function public.poker_pre_action(text, text, text, text, text, integer) from public;
revoke all on function public.poker_show(text, text, text, text) from public;
revoke all on function public.poker_extend(text, text, text, text) from public;
revoke all on function public.poker_call_clock(text, text, text, text, text) from public;
revoke all on function public.poker_delete(text, text, text) from public;
revoke all on function public.poker_rabbit(text, text, text, text) from public;

grant execute on function public.poker_list(text, text) to anon, authenticated;
grant execute on function public.poker_create(text, text, jsonb, text, text) to anon, authenticated;
grant execute on function public.poker_view(text, text, text, text, bigint, text) to anon, authenticated;
grant execute on function public.poker_sit(text, text, text, integer, text, text) to anon, authenticated;
grant execute on function public.poker_act(text, text, text, text, integer, text, integer) to anon, authenticated;
grant execute on function public.poker_rebuy(text, text, text, text) to anon, authenticated;
grant execute on function public.poker_sit_out(text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.poker_leave(text, text, text, text) to anon, authenticated;
grant execute on function public.poker_end(text, text, text, boolean, text, text) to anon, authenticated;
grant execute on function public.poker_settings(text, text, text, text, text, jsonb) to anon, authenticated;
grant execute on function public.poker_pause(text, text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.poker_deal(text, text, text, text, text) to anon, authenticated;
grant execute on function public.poker_vote(text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.poker_claim_host(text, text, text, text) to anon, authenticated;
grant execute on function public.poker_pre_action(text, text, text, text, text, integer) to anon, authenticated;
grant execute on function public.poker_show(text, text, text, text) to anon, authenticated;
grant execute on function public.poker_extend(text, text, text, text) to anon, authenticated;
grant execute on function public.poker_call_clock(text, text, text, text, text) to anon, authenticated;
grant execute on function public.poker_delete(text, text, text) to anon, authenticated;
grant execute on function public.poker_rabbit(text, text, text, text) to anon, authenticated;

-- Tell the API about the new functions straight away.
notify pgrst, 'reload schema';
