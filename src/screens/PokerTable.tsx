import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Avatar, Money, Sheet } from '../components/ui';
import { BackIcon, DotsIcon, TrophyIcon } from '../components/icons';
import { CardSlot, PlayingCard } from '../components/PlayingCard';
import { TableSettingsForm } from '../components/TableSettingsForm';
import { money, parseMoney, toInput } from '../lib/money';
import { rankLabel, suitOf } from '../lib/poker/cards';
import { buzz, chime, keepScreenOn, setSoundEnabled, sfx, soundEnabled, unlockSound } from '../lib/poker/device';
import { tableFx, winFx, type Cue, type Flight, type Geometry, type Point, type TableFx } from '../lib/poker/fx';
import { tableLayout, type TableLayout } from '../lib/poker/layout';
import { describeEvent, lastActions } from '../lib/poker/log';
import { blindsLabel, chipStep, onlineSessionId, raisePresets, summaryOf } from '../lib/poker/record';
import { recordWhenFinished } from '../lib/poker/recorder';
import {
  BETTING,
  IN_PLAY,
  type PokerMe,
  type PokerPot,
  type PokerResult,
  type PokerSeat,
  type PokerTableState,
  type PreAction,
} from '../lib/poker/types';
import { usePokerTable, type TableHandle } from '../lib/poker/useTable';
import { useStore } from '../lib/store';

/** A seat counts as gone quiet when its phone hasn't checked in for this long. */
const OFFLINE_MS = 25_000;

export function PokerTable() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const table = usePokerTable(id);
  const { state, error } = table;

  // The moment the game ends, it starts its way into Sessions.
  useEffect(() => {
    if (state?.phase === 'closed') recordWhenFinished(summaryOf(state));
  }, [state]);

  if (!state) {
    return (
      <div className="pk-screen">
        <div className="pk-inner">
          <header className="pk-head">
            <button className="btn btn-ghost btn-icon" aria-label="Back to tables" onClick={() => navigate('/play')}>
              <BackIcon />
            </button>
            <div className="grow pk-title">Table</div>
          </header>
          <div className="pk-loading">
            {error ? (
              <>
                <p>{error.message}</p>
                <button className="btn" onClick={() => void table.refresh()}>
                  Try again
                </button>
              </>
            ) : (
              <p>Opening the table…</p>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (state.phase === 'closed') return <GameOver state={state} />;
  return <LiveTable table={table} state={state} />;
}

// ---------------------------------------------------------------------------
// The table in play
// ---------------------------------------------------------------------------

function LiveTable({ table, state }: { table: TableHandle; state: PokerTableState }) {
  const navigate = useNavigate();
  const players = useStore((s) => s.ledger.players);
  const currency = useStore((s) => s.ledger.settings.currency);
  const whoAmI = useStore((s) => s.whoAmI);
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);

  const me = state.me;
  const mySeat = me ? (state.seats.find((s) => s.seat === me.seat) ?? null) : null;
  const betting = BETTING.has(state.phase);
  const deciding = state.phase === 'decide';
  // A clock ticks on screen while anyone is thinking -- with no time limit,
  // it's how long they've been at it -- and before the next hand.
  const now = useServerNow(
    state.deadline !== null || state.nextHandAt !== null || (betting && state.turnStarted != null),
    table.clockOffset,
  );
  const runout = useRunout(state);

  useKeepScreenOn(Boolean(me));
  useTurnAlerts(me, state.deadline, now);
  // Sound needs a tap before it's allowed: any tap on the table will do. Only
  // the end of a tap counts on a phone, and capturing means nothing that
  // stops a tap from bubbling can get in the way.
  useEffect(() => {
    const unlock = () => unlockSound();
    const events = ['click', 'touchend', 'pointerup', 'keydown'] as const;
    for (const e of events) document.addEventListener(e, unlock, { capture: true, passive: true });
    unlockSound();
    return () => {
      for (const e of events) document.removeEventListener(e, unlock, { capture: true });
    };
  }, []);

  const player = players.find((p) => p.id === whoAmI && !p.deleted) ?? null;
  const seatedElsewhere = !me && player ? state.seats.find((s) => s.playerId === player.id && !s.leaving) : undefined;
  const canSit = !me && !seatedElsewhere && Boolean(player) && !table.busy;
  const colorOf = (playerId: string) => players.find((p) => p.id === playerId)?.color ?? '#8ba69e';

  const result = state.phase === 'showdown' ? state.lastResult : null;
  const resultShown = Boolean(result) && runout.done;
  const won = useMemo(() => (result ? winnings(result.pots) : new Map<number, number>()), [result]);
  // Face-up hands: tabled while deciding how to run it, shown down, or
  // turned over afterwards by choice.
  const faceUp = useMemo(
    () =>
      new Map<number, number[]>(
        deciding
          ? state.revealed.map((h) => [h.seat, h.cards])
          : [...(result?.shown ?? []), ...(result?.flipped ?? [])].map((h) => [h.seat, h.cards]),
      ),
    [deciding, state.revealed, result],
  );
  const actions = useMemo(() => lastActions(state.log, state.handNo), [state.log, state.handNo]);

  // This phone's seat sits at the bottom; a watcher sees seat 1 there.
  const n = state.maxSeats;
  const base = me?.seat ?? 0;
  const rel = (s: number) => (s - base + n) % n;
  const bySeat = new Map(state.seats.map((s) => [s.seat, s]));
  const board1 = (result ? result.board : state.board).slice(0, runout.count1);
  const board2 = result?.twice ? result.board2.slice(0, runout.count2) : null;
  const highestSeat = Math.max(-1, ...state.seats.map((s) => s.seat));

  // Where everything goes, fitted to the table area as it is on this screen.
  const areaRef = useRef<HTMLDivElement>(null);
  const area = useAreaSize(areaRef);
  const seated = Boolean(me);
  const layout = useMemo(
    () => (area ? tableLayout(area.width, area.height, n, { mine: seated, roomy: area.roomy }) : null),
    [area, n, seated],
  );
  const geo = useMemo<Geometry>(() => tableGeometry(layout, base, n), [layout, base, n]);
  const fx = useTableFx(state, geo, resultShown ? result : null);
  const lands = fx.deal?.handNo === state.handNo ? fx.deal.lands : null;
  const flips = fx.board?.handNo === state.handNo ? fx.board.delays : null;
  const actorSeat = betting && state.toAct !== null && bySeat.has(state.toAct) ? state.toAct : null;
  const budget = turnBudget(state);
  const pot = useTween(state.pot);

  return (
    <div className="pk-screen">
      <div className="pk-inner">
        <header className="pk-head">
          <button className="btn btn-ghost btn-icon" aria-label="Back to tables" onClick={() => navigate('/play')}>
            <BackIcon />
          </button>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="pk-title truncate">{state.name}</div>
            <div className="pk-sub truncate">
              {blindsLabel(state, currency)}
              {state.handNo > 0 ? ` · Hand #${state.handNo}` : ''}
              {state.paused ? ' · paused' : ''}
              {state.endRequested ? ' · last hand' : ''}
            </div>
          </div>
          {table.error ? <span className="pill pill-warn">Reconnecting…</span> : null}
          {state.isHost ? <span className="pill pill-warn pk-host-pill">Host</span> : null}
          <button className="btn btn-ghost btn-icon" aria-label="Table menu" onClick={() => setMenu(true)}>
            <DotsIcon />
          </button>
        </header>

        {table.error?.kind === 'setup' || table.error?.kind === 'auth' ? (
          <div className="banner banner-error" style={{ margin: '0 12px 8px' }}>
            <span>⚠️</span>
            <span>{table.error.message}</span>
          </div>
        ) : null}

        <div className="pk-area" ref={areaRef} style={layout ? areaStyle(layout) : undefined}>
          {layout ? (
            <TableTop
              layout={layout}
              state={state}
              rel={rel}
              actorSeat={actorSeat}
              bySeat={bySeat}
              lands={lands}
              flips={flips}
              live={fx.live}
              board1={board1}
              board2={board2}
              pot={pot}
              now={now}
              runoutDone={runout.done}
              canSit={canSit}
              faceUp={faceUp}
              won={won}
              resultShown={resultShown}
              actions={actions}
              budget={budget}
              colorOf={colorOf}
              onSit={(seatNo) => player && void table.sit(seatNo, { id: player.id, name: player.name })}
              currency={currency}
            />
          ) : null}
          <FlightLayer flights={fx.flights} />
        </div>

        {table.notice ? (
          <button className="pk-notice" onClick={table.clearNotice}>
            {table.notice}
          </button>
        ) : null}

        {me && mySeat ? (
          <Hero
            state={state}
            me={me}
            seat={mySeat}
            now={now}
            land={lands?.get(mySeat.seat)}
            live={fx.live}
            busy={table.busy}
            onExtend={() => void table.extend()}
            currency={currency}
          />
        ) : null}

        <ClockBar table={table} state={state} now={now} />

        {me?.canShow || me?.canRabbit ? (
          <div className="pk-actions pk-showbar">
            {me.canShow ? (
              <button className="btn" disabled={table.busy} onClick={() => void table.show()}>
                Show your cards
              </button>
            ) : null}
            {me.canRabbit ? (
              <button className="btn" disabled={table.busy} onClick={() => void table.rabbit()}>
                Show the rest
              </button>
            ) : null}
          </div>
        ) : null}

        <HostBar table={table} state={state} />

        <Controls
          table={table}
          state={state}
          me={me}
          seat={mySeat}
          player={player}
          seatedElsewhere={seatedElsewhere}
          now={now}
          currency={currency}
        />
      </div>

      {menu ? (
        <TableMenu
          table={table}
          state={state}
          me={me}
          seat={mySeat}
          currency={currency}
          onClose={() => setMenu(false)}
          onSettings={() => {
            setMenu(false);
            table.clearNotice();
            setEditing(true);
          }}
        />
      ) : null}

      {editing ? (
        <Sheet title="Table settings" onClose={() => setEditing(false)}>
          <TableSettingsForm
            initial={state.settings}
            submitLabel="Save changes"
            busy={table.busy}
            error={table.notice}
            handInPlay={IN_PLAY.has(state.phase)}
            minSeats={Math.max(2, highestSeat + 1)}
            onSubmit={(s) => {
              void table.saveSettings(s).then((ok) => {
                if (ok) setEditing(false);
              });
            }}
          />
        </Sheet>
      ) : null}
    </div>
  );
}

/**
 * What's on the table, placed by the layout: the felt, the players round it,
 * their chips and buttons, and the board with the pot and the news under it.
 */
function TableTop({
  layout,
  state,
  rel,
  actorSeat,
  bySeat,
  lands,
  flips,
  live,
  board1,
  board2,
  pot,
  now,
  runoutDone,
  canSit,
  faceUp,
  won,
  resultShown,
  actions,
  budget,
  colorOf,
  onSit,
  currency,
}: {
  layout: TableLayout;
  state: PokerTableState;
  /** A seat's place round the table, counted clockwise from the bottom. */
  rel: (seat: number) => number;
  actorSeat: number | null;
  bySeat: Map<number, PokerSeat>;
  lands: Map<number, [number, number]> | null;
  flips: Map<number, number> | null;
  live: boolean;
  board1: number[];
  board2: number[] | null;
  pot: number;
  now: number;
  runoutDone: boolean;
  canSit: boolean;
  faceUp: Map<number, number[]>;
  won: Map<number, number>;
  resultShown: boolean;
  actions: Map<number, string>;
  budget: number | null;
  colorOf: (playerId: string) => string;
  onSit: (seat: number) => void;
  currency: string;
}) {
  const n = state.maxSeats;
  const betting = BETTING.has(state.phase);
  const deciding = state.phase === 'decide';
  const result = state.phase === 'showdown' ? state.lastResult : null;
  const { felt, center } = layout;
  return (
    <>
      <div className="pk-felt" style={{ left: felt.l, top: felt.t, width: felt.w, height: felt.h, borderRadius: felt.radius }} />

      {/* A pool of light under whoever's turn it is, gliding round as it passes. */}
      {actorSeat !== null ? (
        <div
          className={`pk-spot ${state.clock ? 'pk-spot-clock' : ''}`.trim()}
          style={at(layout.seats[rel(actorSeat)])}
          aria-hidden="true"
        />
      ) : null}

      {Array.from({ length: n }, (_, seatNo) => {
        const pos = layout.seats[rel(seatNo)];
        const s = bySeat.get(seatNo);
        if (!s) {
          return (
            <div key={seatNo} className="pk-seat pk-seat-empty" style={at(pos)}>
              {canSit && state.seats.length < n ? (
                <button className="pk-empty" aria-label={`Sit in seat ${seatNo + 1}`} onClick={() => onSit(seatNo)}>
                  Sit
                </button>
              ) : (
                <span className="pk-empty pk-empty-faint" aria-hidden="true" />
              )}
            </div>
          );
        }
        const isTurn = actorSeat === seatNo;
        return (
          <SeatView
            key={seatNo}
            seat={s}
            handNo={state.handNo}
            pos={pos}
            color={colorOf(s.playerId)}
            isTurn={isTurn}
            timeLeft={isTurn && state.deadline !== null ? state.deadline - now : null}
            turnMs={budget}
            clock={isTurn && Boolean(state.clock)}
            showBacks={(betting || deciding) && s.inHand && !s.folded && !s.isMe && !faceUp.has(seatNo)}
            shownCards={!s.isMe ? (faceUp.get(seatNo) ?? null) : null}
            lands={lands?.get(seatNo)}
            live={live}
            won={resultShown ? (won.get(seatNo) ?? 0) : 0}
            action={betting ? (actions.get(seatNo) ?? null) : null}
            vote={deciding && s.inHand && !s.folded ? s.ritVote : undefined}
            isHost={state.host.playerId !== null && s.playerId === state.host.playerId}
            offline={state.serverNow - s.lastSeen > OFFLINE_MS}
            currency={currency}
          />
        );
      })}

      {betting
        ? state.seats
            .filter((s) => s.bet > 0)
            .map((s) => (
              // A new amount is a new pill, popping up as the chips land.
              <BetPill key={`bet-${s.seat}-${state.handNo}-${s.bet}`} pos={layout.bets[rel(s.seat)]} live={live}>
                <span className="pk-chip" aria-hidden="true" />
                {money(s.bet, currency)}
              </BetPill>
            ))
        : null}

      {state.button !== null && state.phase !== 'waiting' && bySeat.has(state.button) ? (
        <Marker pos={layout.dealer[rel(state.button)]} className="pk-dealer" label="Dealer button">
          D
        </Marker>
      ) : null}
      {state.phase !== 'waiting' && state.sbSeat != null && bySeat.has(state.sbSeat) ? (
        <Marker pos={layout.blinds[rel(state.sbSeat)]} className="pk-blind pk-blind-sb" label="Small blind">
          SB
        </Marker>
      ) : null}
      {state.phase !== 'waiting' && state.bbSeat != null && bySeat.has(state.bbSeat) ? (
        <Marker pos={layout.blinds[rel(state.bbSeat)]} className="pk-blind pk-blind-bb" label="Big blind">
          BB
        </Marker>
      ) : null}

      <div
        className={`pk-center ${board2 ? 'pk-center-twice' : ''}`.trim()}
        style={{ top: center.top, width: center.width, '--pk-status-w': `${center.status}px` } as CSSProperties}
      >
        <Board
          cards={board1}
          rest={result?.rabbit ?? null}
          handNo={state.handNo}
          label={board2 ? '1' : null}
          flips={flips}
          live={live}
        />
        {board2 ? <Board cards={board2} handNo={state.handNo} label="2" keyPrefix="r2" flips={null} live={live} /> : null}
        {(betting || deciding) && state.pot > 0 ? (
          <div className="pk-pot">
            Pot <Money cents={pot} colored={false} />
          </div>
        ) : null}
        <div className="pk-status" aria-live="polite">
          <StatusLine state={state} runoutDone={runoutDone} now={now} currency={currency} />
        </div>
      </div>
    </>
  );
}

/** Places something by its middle, in pixels from the corner of the table area. */
function at(p: Point): CSSProperties {
  return { left: p.x, top: p.y };
}

/** The card and seat sizes the layout chose, for the table's CSS. */
function areaStyle(layout: TableLayout): CSSProperties {
  return {
    '--pk-board-card': `${layout.sizes.board}px`,
    '--pk-seat-card': `${layout.sizes.seatCard}px`,
    '--pk-seat-w': `${layout.sizes.seat}px`,
  } as CSSProperties;
}

/**
 * Five slots of board; `label` numbers the boards when it's run twice. New
 * cards turn over as they come -- the flop one after another, once the bets
 * are in -- but what's already out when the table opens just sits there.
 * After a fold, `rest` is the rest of the board as it would have come,
 * faded: it was never played.
 */
function Board({
  cards,
  rest = null,
  handNo,
  label,
  flips,
  live,
  keyPrefix = 'r1',
}: {
  cards: number[];
  rest?: number[] | null;
  handNo: number;
  label: string | null;
  flips: Map<number, number> | null;
  live: boolean;
  keyPrefix?: string;
}) {
  return (
    <div className="pk-board">
      {label ? <span className="pk-board-label">{label}</span> : null}
      {[0, 1, 2, 3, 4].map((i) => {
        if (cards[i] !== undefined) {
          return <FlipCard key={`${keyPrefix}-${handNo}-${i}`} card={cards[i]} flip={live} delay={flips?.get(i) ?? 0} />;
        }
        const would = rest?.[i - cards.length];
        if (would !== undefined) {
          return (
            <span key={`${keyPrefix}-rest-${handNo}-${i}`} className="pk-rabbit">
              <FlipCard card={would} flip={live} delay={flips?.get(i) ?? 0} />
            </span>
          );
        }
        return <CardSlot key={`${keyPrefix}-slot-${i}`} />;
      })}
    </div>
  );
}

function SeatView({
  seat: s,
  handNo,
  pos,
  color,
  isTurn,
  timeLeft,
  turnMs,
  clock,
  showBacks,
  shownCards,
  lands,
  live,
  won,
  action,
  vote,
  isHost,
  offline,
  currency,
}: {
  seat: PokerSeat;
  handNo: number;
  pos: { x: number; y: number };
  color: string;
  isTurn: boolean;
  timeLeft: number | null;
  /** The whole of their time this turn; null with no time limit. */
  turnMs: number | null;
  /** The host has called the clock on them. */
  clock: boolean;
  showBacks: boolean;
  shownCards: number[] | null;
  /** When their two cards land, if they're being dealt right now. */
  lands: [number, number] | undefined;
  live: boolean;
  won: number;
  action: string | null;
  /** Their answer to "run it twice?": undefined when nothing is being decided. */
  vote: boolean | null | undefined;
  isHost: boolean;
  offline: boolean;
  currency: string;
}) {
  const stack = useTween(s.stack);
  const cls = [
    'pk-seat',
    isTurn ? 'turn' : '',
    s.inHand && s.folded ? 'folded' : '',
    s.sittingOut || s.leaving ? 'away' : '',
    won > 0 ? 'winner' : '',
    s.isMe ? 'mine' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const tag: { text: string; tone?: string } | null =
    won > 0 ? { text: `+${money(won, currency)}`, tone: 'win' }
    : vote !== undefined ? (vote === null ? { text: 'Twice?', tone: 'vote' } : { text: vote ? 'Twice' : 'Once', tone: vote ? 'win' : undefined })
    : clock ? { text: 'Clock', tone: 'clock' }
    : s.leaving ? { text: 'Left' }
    : s.allIn && s.inHand && !s.folded ? { text: 'All-in', tone: 'allin' }
    : isTurn ? { text: 'Thinking', tone: 'turn' }
    : action ? { text: action, tone: action === 'Fold' ? 'fold' : undefined }
    : s.sittingOut ? { text: 'Sitting out' }
    : offline && !s.isMe ? { text: 'Offline' }
    : s.stack === 0 && !s.inHand ? { text: 'Busted' }
    : null;

  const fraction = timeLeft === null || !turnMs ? 0 : Math.max(0, Math.min(1, timeLeft / turnMs));

  return (
    <div className={cls} style={at(pos)}>
      <div className="pk-seat-cards">
        {shownCards
          ? shownCards.map((c, i) => (
              <FlipCard key={`up-${handNo}-${i}`} card={c} size="sm" glow={won > 0} flip={live} delay={i * 90} />
            ))
          : showBacks
            ? [0, 1].map((i) => <DealtCard key={`back-${handNo}-${i}`} land={lands?.[i]} />)
            : null}
      </div>
      <div className="pk-plate">
        <Avatar name={s.name} color={color} size="sm" />
        <div style={{ minWidth: 0 }}>
          <div className="pk-name">
            {s.isMe ? 'You' : s.name}
            {isHost ? <span className="pk-crown" title="Host" aria-label="Host"> ★</span> : null}
          </div>
          <div className="pk-stack">{money(stack, currency)}</div>
        </div>
        {isTurn ? (
          timeLeft === null ? (
            // No time limit: a gentle sweep says they're thinking.
            <div className="pk-timer pk-timer-open" aria-hidden="true">
              <i />
            </div>
          ) : (
            <div className={`pk-timer ${clock ? 'clock' : fraction < 0.25 ? 'low' : ''}`.trim()}>
              <i style={{ width: `${fraction * 100}%` }} />
            </div>
          )
        ) : null}
      </div>
      {tag ? (
        <div key={tag.text} className={`pk-tag ${tag.tone ? `pk-tag-${tag.tone}` : ''}`}>
          {tag.text}
        </div>
      ) : null}
    </div>
  );
}

/** "Ana wins $2.50 · Flush", or for a split, "Ana & Ben split $2.50". */
function PotLine({ pot, label, currency }: { pot: PokerPot; label: string | null; currency: string }) {
  return (
    <div className="pk-result">
      {label ? <span className="pk-potname">{label}: </span> : null}
      <strong>{pot.names.join(' & ')}</strong> {pot.names.length > 1 ? 'split' : 'wins'} {money(pot.amount, currency)}
      {pot.hand ? <span className="pk-hand"> · {pot.hand}</span> : null}
    </div>
  );
}

function StatusLine({
  state,
  runoutDone,
  now,
  currency,
}: {
  state: PokerTableState;
  runoutDone: boolean;
  now: number;
  currency: string;
}): ReactNode {
  const host = state.host.name ?? 'the host';
  const between = (
    <>
      {state.endRequested ? (
        <div className="pk-next">That was the last hand</div>
      ) : state.paused ? (
        <div className="pk-next">Paused by {state.isHost ? 'you' : host}</div>
      ) : !state.autoDeal ? (
        <div className="pk-next">{state.isHost ? 'Deal when everyone’s ready' : `Waiting for ${host} to deal`}</div>
      ) : state.nextHandAt !== null && state.nextHandAt > now ? (
        <div className="pk-next">Next hand in {Math.ceil((state.nextHandAt - now) / 1000)}</div>
      ) : null}
    </>
  );

  if (state.phase === 'waiting') {
    const ready = state.seats.filter((s) => !s.sittingOut && s.stack > 0 && !s.leaving).length;
    if (state.seats.length === 0) return 'Waiting for players to sit down';
    if (ready < 2) return 'Waiting for another player';
    return state.autoDeal && !state.paused ? 'Shuffling up…' : between;
  }
  if (BETTING.has(state.phase)) {
    const actor = state.seats.find((s) => s.seat === state.toAct);
    if (!actor) return null;
    // Time left on their clock; with no limit, how long they've been thinking.
    const time =
      state.deadline !== null
        ? `${state.clock ? 'clock ' : ''}${clockText(Math.max(0, state.deadline - now))}`
        : state.turnStarted != null && now - state.turnStarted >= 10_000
          ? `thinking ${clockText(now - state.turnStarted, true)}`
          : null;
    return (
      <span className="pk-turnline">
        {actor.isMe ? <strong className="pk-yours">Your turn</strong> : <strong className="pk-actor">{actor.name}’s turn</strong>}
        {time ? <span className={`pk-turntime ${state.clock ? 'clock' : ''}`.trim()}> · {time}</span> : null}
      </span>
    );
  }
  if (state.phase === 'decide') {
    const waiting = state.seats.filter((s) => s.inHand && !s.folded && s.ritVote === null);
    const left = state.deadline !== null ? Math.max(0, Math.ceil((state.deadline - now) / 1000)) : null;
    return (
      <>
        <strong className="pk-yours">All in. Run it twice?</strong>
        <div className="pk-next">
          {waiting.length > 0 ? `Waiting for ${waiting.map((s) => (s.isMe ? 'you' : s.name)).join(', ')}` : 'Everyone’s answered'}
          {left !== null ? ` · ${left}s` : ''}
        </div>
      </>
    );
  }
  if (state.phase === 'showdown' && state.lastResult) {
    if (!runoutDone) return state.lastResult.twice ? 'Running it twice…' : 'Running it out…';
    const r = state.lastResult;
    // Which pot each line belongs to: run twice, a pot's halves come in turn
    // (and a one-chip pot has only a first half).
    let layer = -1;
    const layers = r.pots.map((p) => (p.run === 2 ? layer : ++layer));
    const sidePots = layer > 0;
    return (
      <>
        {r.pots.length === 0 && r.uncontested ? (
          <div className="pk-result">
            Everyone folded to <strong>{r.uncontested.name}</strong>
          </div>
        ) : (
          r.pots.map((p, i) => {
            const potName = sidePots ? (layers[i] === 0 ? 'Main' : `Side ${layers[i]}`) : null;
            const label = r.twice ? [`Board ${p.run}`, potName].filter(Boolean).join(', ') : potName ? `${potName} pot` : null;
            return <PotLine key={i} pot={p} label={label} currency={currency} />;
          })
        )}
        {r.rabbit?.length ? <div className="pk-next pk-rabbit-note">Faded: what would have come</div> : null}
        {between}
      </>
    );
  }
  return null;
}

function Hero({
  state,
  me,
  seat,
  now,
  land,
  live,
  busy,
  onExtend,
  currency,
}: {
  state: PokerTableState;
  me: PokerMe;
  seat: PokerSeat;
  now: number;
  /** When your cards land, while they're being dealt. */
  land: [number, number] | undefined;
  live: boolean;
  busy: boolean;
  onExtend: () => void;
  currency: string;
}) {
  const stack = useTween(seat.stack);
  const dealtIn = seat.inHand && me.cards !== null;
  const left = me.isTurn && state.deadline !== null ? Math.max(0, state.deadline - now) : null;
  const total = turnBudget(state) ?? 1;
  const label = !dealtIn
    ? seat.sittingOut
      ? 'Sitting out'
      : IN_PLAY.has(state.phase)
        ? 'You’re in from the next hand'
        : ''
    : seat.folded
      ? 'Folded'
      : (me.best ?? preflopLabel(me.cards!));

  return (
    <div className={`pk-hero ${me.isTurn || me.canVote ? 'pk-hero-turn' : ''}`}>
      <div className="pk-hero-cards">
        {dealtIn ? (
          me.cards!.map((c, i) => (
            <FlipCard
              key={`${state.handNo}-${i}`}
              card={c}
              size="lg"
              dim={seat.folded}
              flip={live}
              delay={land?.[i] ?? i * 90}
            />
          ))
        ) : (
          <>
            <CardSlot size="lg" />
            <CardSlot size="lg" />
          </>
        )}
      </div>
      <div className="pk-hero-info">
        <div className="pk-best">{label}</div>
        <div className="pk-mine">
          <Money cents={stack} colored={false} /> in front of you
          {seat.bet > 0 && BETTING.has(state.phase) ? <> · {money(seat.bet, currency)} bet</> : null}
        </div>
        {left !== null ? (
          <div className="pk-turnrow">
            <div
              className={`pk-turnbar ${state.clock ? 'clock' : left < total * 0.25 ? 'low' : ''}`.trim()}
              role="timer"
              aria-label={`${Math.ceil(left / 1000)} seconds left`}
            >
              <i style={{ width: `${Math.min(100, (left / total) * 100)}%` }} />
              <span>
                {state.clock ? 'Clock · ' : ''}
                {clockText(left)}
              </span>
            </div>
            {me.canExtend ? (
              <button className="pk-extend" disabled={busy} onClick={onExtend} aria-label="Take another minute">
                +1 min
              </button>
            ) : null}
          </div>
        ) : me.isTurn && state.deadline === null && state.turnStarted !== undefined ? (
          <div className="pk-mine pk-nolimit">No time limit: take as long as you need</div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The host's buttons for between hands: deal the next one (at a table where
 * the host deals), or start dealing again after a pause.
 */
function HostBar({ table, state }: { table: TableHandle; state: PokerTableState }) {
  if (!state.isHost || IN_PLAY.has(state.phase) || state.endRequested) return null;
  const ready = state.seats.filter((s) => !s.sittingOut && s.stack > 0 && !s.leaving).length >= 2;
  if (state.paused) {
    return (
      <div className="pk-actions pk-hostbar">
        <button className="btn btn-primary" disabled={table.busy} onClick={() => void table.pause(false)}>
          Restart dealing
        </button>
      </div>
    );
  }
  if (state.autoDeal) return null;
  return (
    <div className="pk-actions pk-hostbar">
      <button className="btn btn-primary" disabled={table.busy || !ready} onClick={() => void table.deal()}>
        {ready ? (state.handNo === 0 ? 'Deal the first hand' : 'Deal next hand') : 'Waiting for two players'}
      </button>
    </div>
  );
}

/**
 * The host's way to move a slow player along: once someone has been
 * thinking for a minute, the host can call the clock on them -- 30 seconds,
 * and no more time to take.
 */
function ClockBar({ table, state, now }: { table: TableHandle; state: PokerTableState; now: number }) {
  const actor = state.seats.find((s) => s.seat === state.toAct);
  if (!state.isHost || !BETTING.has(state.phase) || !actor || actor.isMe || state.clock) return null;
  if (state.turnStarted == null || now - state.turnStarted < 60_000) return null;
  return (
    <div className="pk-actions pk-hostbar pk-clockbar">
      <button className="btn" disabled={table.busy} onClick={() => void table.callClock()}>
        Call the clock on {actor.name}
      </button>
    </div>
  );
}

function Controls({
  table,
  state,
  me,
  seat,
  player,
  seatedElsewhere,
  now,
  currency,
}: {
  table: TableHandle;
  state: PokerTableState;
  me: PokerMe | null;
  seat: PokerSeat | null;
  player: { id: string; name: string } | null;
  seatedElsewhere: PokerSeat | undefined;
  now: number;
  currency: string;
}) {
  // The raise panel belongs to one decision: once the hand moves on, it's shut.
  const turnKey = `${state.handNo}:${state.phase}:${me?.isTurn}:${state.currentBet}`;
  const [raisingFor, setRaisingFor] = useState<string | null>(null);
  const raising = raisingFor === turnKey;
  const setRaising = (on: boolean) => setRaisingFor(on ? turnKey : null);

  if (!me || !seat) {
    if (!player) {
      return (
        <div className="pk-wait">
          <Link to="/play">Choose who you are</Link> on the Play tab to sit down.
        </div>
      );
    }
    if (seatedElsewhere) {
      return (
        <div className="pk-wait stack-sm">
          <span>You&apos;re sitting at this table on another device.</span>
          <button
            className="btn btn-primary"
            disabled={table.busy}
            onClick={() => void table.sit(seatedElsewhere.seat, player)}
          >
            Play from this phone instead
          </button>
        </div>
      );
    }
    if (state.seats.length >= state.maxSeats) return <div className="pk-wait">The table is full, but you can watch.</div>;
    return (
      <div className="pk-wait">
        Tap an empty seat to sit down with {money(state.buyIn, currency)}.
      </div>
    );
  }

  if (state.phase === 'decide' && seat.inHand && !seat.folded) {
    if (me.canVote) {
      const left = state.deadline !== null ? Math.max(0, Math.ceil((state.deadline - now) / 1000)) : null;
      return (
        <div className="pk-vote">
          <div className="pk-vote-q">
            Run it twice? Everyone in the hand has to agree.{left !== null ? ` ${left}s` : ''}
          </div>
          <div className="pk-actions" style={{ paddingTop: 0 }}>
            <button className="btn" disabled={table.busy} onClick={() => void table.vote(false)}>
              Once
            </button>
            <button className="btn btn-primary" disabled={table.busy} onClick={() => void table.vote(true)}>
              Twice
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="pk-wait">
        You said {me.vote ? 'twice' : 'once'}. {me.vote ? 'Waiting for the others…' : ''}
      </div>
    );
  }

  if (me.isTurn) {
    if (raising && me.canRaise) {
      return (
        <RaisePanel
          state={state}
          me={me}
          busy={table.busy}
          currency={currency}
          onCancel={() => setRaising(false)}
          onRaise={(amount) => void table.act('raise', amount)}
        />
      );
    }
    const allInCall = me.canCall && me.toCall >= seat.stack;
    return (
      // Slides up afresh for each decision.
      <div key={turnKey} className="pk-actions pk-actions-turn">
        {me.canCall ? (
          <button className="btn pk-fold" disabled={table.busy} onClick={() => void table.act('fold')}>
            Fold
          </button>
        ) : null}
        {me.canCheck ? (
          <button className="btn pk-check" disabled={table.busy} onClick={() => void table.act('check')}>
            Check
          </button>
        ) : null}
        {me.canCall ? (
          <button className="btn pk-call" disabled={table.busy} onClick={() => void table.act('call', me.toCall)}>
            {allInCall ? 'All-in' : 'Call'} {money(me.toCall, currency)}
          </button>
        ) : null}
        {me.canRaise ? (
          <button className="btn btn-primary" disabled={table.busy} onClick={() => setRaising(true)}>
            {state.currentBet === 0 ? 'Bet' : 'Raise'}
          </button>
        ) : null}
      </div>
    );
  }

  if (seat.sittingOut) {
    return (
      <div className="pk-actions">
        <button className="btn btn-primary" disabled={table.busy} onClick={() => void table.sitOut(false)}>
          I&apos;m back, deal me in
        </button>
      </div>
    );
  }

  if (seat.stack === 0 && me.canRebuy) {
    return (
      <div className="pk-actions">
        <button className="btn" disabled={table.busy} onClick={() => void table.leave()}>
          Leave
        </button>
        <button className="btn btn-primary" disabled={table.busy} onClick={() => void table.rebuy()}>
          Buy in again · {money(state.buyIn, currency)}
        </button>
      </div>
    );
  }

  const actor = state.seats.find((s) => s.seat === state.toAct);
  // A database still on 1.3 doesn't send preAction at all; don't offer what it can't do.
  if (BETTING.has(state.phase) && seat.inHand && !seat.folded && !seat.allIn && actor && 'preAction' in me) {
    return <PreActions table={table} me={me} waitingFor={actor.name} currency={currency} />;
  }
  return (
    <div className="pk-wait">
      {BETTING.has(state.phase) && seat.inHand && !seat.folded && actor
        ? `Waiting for ${actor.name}…`
        : IN_PLAY.has(state.phase)
          ? 'Waiting for the next hand'
          : state.phase === 'waiting' && state.autoDeal
            ? 'The next hand deals as soon as two players are in'
            : ' '}
    </div>
  );
}

/**
 * While others act: line up your own move so it happens the instant your
 * turn comes. The server plays it, so it works even if the phone sleeps;
 * "Check" and "Call" are dropped if the bet moves, and you decide.
 */
function PreActions({
  table,
  me,
  waitingFor,
  currency,
}: {
  table: TableHandle;
  me: PokerMe;
  waitingFor: string;
  currency: string;
}) {
  const options: { kind: PreAction; amount: number | null; label: string }[] =
    me.toCall === 0
      ? [
          { kind: 'checkfold', amount: null, label: 'Check/Fold' },
          { kind: 'check', amount: null, label: 'Check' },
          { kind: 'callany', amount: null, label: 'Call any' },
        ]
      : [
          { kind: 'checkfold', amount: null, label: 'Fold' },
          { kind: 'call', amount: me.toCall, label: `Call ${money(me.toCall, currency)}` },
          { kind: 'callany', amount: null, label: 'Call any' },
        ];
  const chosen = me.preAction;
  const isChosen = (o: (typeof options)[number]) =>
    chosen?.kind === o.kind && (o.kind !== 'call' || chosen.amount === o.amount);

  return (
    <div className="pk-pre">
      <div className="pk-pre-label">
        Waiting for {waitingFor}… {chosen ? 'Lined up:' : 'Line up your move:'}
      </div>
      <div className="pk-pre-row" role="group" aria-label="Line up your move">
        {options.map((o) => (
          <button
            key={o.kind}
            className={`pk-pre-opt ${isChosen(o) ? 'active' : ''}`.trim()}
            aria-pressed={isChosen(o)}
            disabled={table.busy}
            onClick={() => void table.preAction(isChosen(o) ? null : o.kind, o.amount)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function RaisePanel({
  state,
  me,
  busy,
  currency,
  onCancel,
  onRaise,
}: {
  state: PokerTableState;
  me: PokerMe;
  busy: boolean;
  currency: string;
  onCancel: () => void;
  onRaise: (amount: number) => void;
}) {
  const presets = raisePresets(state, me);
  const [amount, setAmount] = useState(me.minRaiseTo);
  const [typed, setTyped] = useState<string | null>(null);
  const { minRaiseTo: min, maxRaiseTo: max } = me;
  const step = chipStep(state);
  const snap = (v: number) => (v >= max ? max : Math.max(min, Math.round(v / step) * step));

  const typedValue = typed === null ? amount : parseMoney(typed);
  const valid = typedValue >= min && typedValue <= max;
  const value = valid ? typedValue : amount;
  const verb = value >= max ? 'All-in' : state.currentBet === 0 ? 'Bet' : 'Raise to';

  return (
    <div className="pk-raise">
      <div className="pk-presets">
        {presets.map((p) => (
          <button
            key={p.label}
            className={`btn btn-sm ${value === p.amount ? 'btn-primary' : ''}`}
            onClick={() => {
              setAmount(p.amount);
              setTyped(null);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="row" style={{ gap: 10 }}>
        <input
          className="pk-slider grow"
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label="Raise amount"
          onChange={(e) => {
            setAmount(snap(Number(e.target.value)));
            setTyped(null);
          }}
        />
        <input
          className="input input-money pk-amount"
          inputMode="decimal"
          aria-label="Raise to"
          value={typed ?? toInput(value)}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => {
            if (valid) setAmount(typedValue);
            setTyped(null);
          }}
        />
      </div>
      {!valid ? (
        <p className="hint" style={{ textAlign: 'center' }}>
          Between {money(min, currency)} and {money(max, currency)}
        </p>
      ) : null}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" onClick={onCancel}>
          Back
        </button>
        <button className="btn btn-primary grow" disabled={busy || !valid} onClick={() => onRaise(value)}>
          {verb} {money(value, currency)}
        </button>
      </div>
    </div>
  );
}

function TableMenu({
  table,
  state,
  me,
  seat,
  currency,
  onClose,
  onSettings,
}: {
  table: TableHandle;
  state: PokerTableState;
  me: PokerMe | null;
  seat: PokerSeat | null;
  currency: string;
  onClose: () => void;
  onSettings: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [sound, setSound] = useState(soundEnabled);
  const rows = [...state.entries]
    .map((e) => ({ ...e, net: e.cashedOut + e.stack - e.boughtIn }))
    .sort((a, b) => b.net - a.net);
  const inHand = Boolean(seat && seat.inHand && !seat.folded && IN_PLAY.has(state.phase));
  const host = state.host.name ?? 'Nobody';
  const between = !IN_PLAY.has(state.phase);

  if (leaving && me && seat) {
    return (
      <Sheet title="Leave the table?" onClose={onClose}>
        <p style={{ fontSize: 14, lineHeight: 1.6, color: 'var(--text-dim)', marginBottom: 18 }}>
          You&apos;ll cash out with {money(seat.stack, currency)}, and that goes into Sessions when
          the game ends.{inHand ? ' You’re in this hand, so leaving now folds it.' : ''}
          {state.isHost ? ' Someone still at the table takes over as host.' : ''}
        </p>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn grow" onClick={() => setLeaving(false)}>
            Stay
          </button>
          <button
            className="btn btn-danger grow"
            onClick={() => {
              void table.leave();
              onClose();
            }}
          >
            Leave
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title={state.name} onClose={onClose}>
      {state.isHost ? (
        <>
          <div className="section-label" style={{ marginTop: 0 }}>
            You&apos;re the host
          </div>
          <div className="stack-sm">
            <button className="btn btn-block" onClick={onSettings}>
              Table settings
            </button>
            {!state.autoDeal && between && !state.endRequested ? (
              <button className="btn btn-block" onClick={() => { void table.deal(); onClose(); }}>
                Deal next hand
              </button>
            ) : null}
            {state.autoDeal ? (
              state.paused ? (
                <button className="btn btn-block" onClick={() => { void table.pause(false); onClose(); }}>
                  Restart dealing
                </button>
              ) : (
                <button className="btn btn-block" onClick={() => { void table.pause(true); onClose(); }}>
                  Pause after this hand
                </button>
              )
            ) : null}
            {state.endRequested ? (
              <button className="btn btn-block" onClick={() => { void table.end(false); onClose(); }}>
                Keep playing after this hand
              </button>
            ) : (
              <button className="btn btn-danger btn-block" onClick={() => { void table.end(true); onClose(); }}>
                {between ? 'End the game now' : 'End the game after this hand'}
              </button>
            )}
            <p className="hint">Ending pays everyone out and adds the game to Sessions.</p>
          </div>
        </>
      ) : (
        <div className="stack-sm" style={{ marginBottom: 4 }}>
          <p className="hint">
            {host} is hosting: they set the stakes, deal and end the game.
            {state.host.away ? ' They seem to have gone quiet.' : ''}
          </p>
          {state.host.away && me ? (
            <button className="btn btn-block" onClick={() => { void table.claimHost(); onClose(); }}>
              Take over as host
            </button>
          ) : null}
        </div>
      )}

      <div className="section-label">At this table</div>
      {rows.length === 0 ? (
        <p className="hint">Nobody has sat down yet.</p>
      ) : (
        <div className="card">
          {rows.map((e) => (
            <div key={e.playerId} className="lb-row" style={{ cursor: 'default' }}>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="lb-name">{e.name}</div>
                <div className="lb-meta">
                  In for {money(e.boughtIn, currency)} ·{' '}
                  {e.stack > 0 ? `${money(e.stack, currency)} in front of them` : `left with ${money(e.cashedOut, currency)}`}
                </div>
              </div>
              <Money cents={e.net} signed className="lb-net" />
            </div>
          ))}
        </div>
      )}

      {me && seat ? (
        <div className="stack-sm" style={{ marginTop: 14 }}>
          {seat.sittingOut ? (
            <button className="btn btn-block" onClick={() => { void table.sitOut(false); onClose(); }}>
              I&apos;m back, deal me in
            </button>
          ) : (
            <button className="btn btn-block" onClick={() => { void table.sitOut(true); onClose(); }}>
              Sit out the next hands
            </button>
          )}
          <button
            className="btn btn-block"
            disabled={!me.canRebuy}
            onClick={() => { void table.rebuy(); onClose(); }}
          >
            Add a buy-in · {money(state.buyIn, currency)}
          </button>
          {!me.canRebuy ? <p className="hint">You can add chips once you&apos;re out of this hand.</p> : null}
          <button className="btn btn-danger btn-block" onClick={() => setLeaving(true)}>
            Leave table · cash out {money(seat.stack, currency)}
          </button>
        </div>
      ) : null}

      <div className="section-label">On this phone</div>
      <div className="row-between" style={{ gap: 12 }}>
        <span className="hint" style={{ fontSize: 13 }}>
          Cards and chips, a chime when it&apos;s your turn, and a warning as your time runs out. On iPhone the
          silent switch mutes them.
        </span>
        <button
          className={`btn btn-sm ${sound ? 'btn-primary' : ''}`.trim()}
          aria-pressed={sound}
          onClick={() => {
            setSoundEnabled(!sound);
            setSound(!sound);
            // Turning it on is a tap, so it can play straight away.
            if (!sound) {
              unlockSound();
              setTimeout(() => chime('turn'), 50);
            }
          }}
        >
          Sound {sound ? 'on' : 'off'}
        </button>
      </div>

      <div className="section-label">House rules</div>
      <p className="hint">
        {blindsLabel(state.settings, currency)} · {money(state.settings.buyIn, currency)} buy-in ·{' '}
        {state.settings.turnSeconds === 0 ? 'no time limit' : `${state.settings.turnSeconds}s to act`} ·{' '}
        {state.settings.anyRaise ? 'raises of any size' : 'standard minimum raise'} ·{' '}
        {state.settings.runTwice ? 'run it twice allowed' : 'no running it twice'} ·{' '}
        {state.settings.rabbitHunt === 'always'
          ? 'the rest of the board shown after a fold · '
          : state.settings.rabbitHunt === 'ask'
            ? 'the rest of the board shown after a fold if someone asks · '
            : ''}
        {state.settings.autoDeal ? `next hand after ${state.settings.dealDelay}s` : 'the host deals each hand'}
        {state.pending ? ' (new blinds from the next hand)' : ''}
      </p>

      <div className="section-label">Hand history</div>
      <div className="pk-history">
        {[...state.log].reverse().map((e) => {
          const text = describeEvent(e, currency);
          return text ? (
            <div key={e.id} className={`pk-log pk-log-${e.k}`}>
              {text}
            </div>
          ) : null;
        })}
      </div>
    </Sheet>
  );
}

function GameOver({ state }: { state: PokerTableState }) {
  const navigate = useNavigate();
  const currency = useStore((s) => s.ledger.settings.currency);
  const recorded = useStore((s) => s.ledger.sessions.some((x) => x.id === onlineSessionId(state.id) && !x.deleted));
  const rows = [...state.entries]
    .map((e) => ({ ...e, net: e.cashedOut - e.boughtIn }))
    .sort((a, b) => b.net - a.net);

  return (
    <div className="pk-screen">
      <div className="pk-inner pk-scroll">
        <header className="pk-head">
          <button className="btn btn-ghost btn-icon" aria-label="Back to tables" onClick={() => navigate('/play')}>
            <BackIcon />
          </button>
          <div className="grow pk-title truncate">{state.name}</div>
        </header>
        <div className="page">
          <div className="empty" style={{ paddingBottom: 18 }}>
            <div className="empty-icon">
              <TrophyIcon className="empty-glyph" />
            </div>
            <h3>Game over</h3>
            <p>
              {state.handNo > 0
                ? `${state.handNo} hand${state.handNo === 1 ? '' : 's'} played, and everyone has been paid out.`
                : 'No hands were played, so there is nothing to record.'}
            </p>
          </div>

          {state.handNo > 0 && rows.length > 0 ? (
            <div className="card" style={{ marginBottom: 14 }}>
              {rows.map((e) => (
                <div key={e.playerId} className="lb-row" style={{ cursor: 'default' }}>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="lb-name">{e.name}</div>
                    <div className="lb-meta">
                      In for {money(e.boughtIn, currency)} · out with {money(e.cashedOut, currency)}
                    </div>
                  </div>
                  <Money cents={e.net} signed className="lb-net" />
                </div>
              ))}
            </div>
          ) : null}

          <div className="stack-sm">
            {state.handNo > 0 ? (
              recorded ? (
                <Link className="btn btn-block" to={`/sessions/${onlineSessionId(state.id)}`}>
                  See it in Sessions
                </Link>
              ) : (
                <p className="hint center">Adding it to Sessions…</p>
              )
            ) : null}
            <Link className="btn btn-primary btn-block" to="/play">
              Back to tables
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Geometry and small helpers
// ---------------------------------------------------------------------------

/** Where things are, for things moving between them; this phone's seat at the bottom. */
function tableGeometry(layout: TableLayout | null, base: number, n: number): Geometry {
  const rel = (s: number) => (s - base + n) % n;
  const none: Point = { x: 0, y: 0 };
  return {
    seat: (s) => layout?.seats[rel(s)] ?? none,
    cards: (s) => layout?.cards[rel(s)] ?? none,
    bet: (s) => layout?.bets[rel(s)] ?? none,
    pot: layout?.pot ?? none,
    deck: layout?.deck ?? none,
    muck: layout?.deck ?? none,
  };
}

/**
 * The table area's size, kept up to date as it changes, and whether the
 * screen is tall enough for full-size cards.
 */
function useAreaSize(ref: { current: HTMLElement | null }): { width: number; height: number; roomy: boolean } | null {
  const [size, setSize] = useState<{ width: number; height: number; roomy: boolean } | null>(null);
  // Before the first paint, so the table never shows laid out for no size at all.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const next = { width: el.clientWidth, height: el.clientHeight, roomy: window.innerHeight > 700 };
      setSize((was) =>
        was && was.width === next.width && was.height === next.height && was.roomy === next.roomy ? was : next,
      );
    };
    read();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return size;
}

/**
 * All the time the player to act has this turn, extra minutes included,
 * for the bar that runs down; null with no clock running.
 */
function turnBudget(state: PokerTableState): number | null {
  if (state.deadline === null || !BETTING.has(state.phase)) return null;
  if (state.clock) return 30_000;
  if (state.turnStarted != null) return Math.max(1, state.deadline - state.turnStarted);
  return Math.max(1, state.turnSeconds * 1000);
}

/** "23s", or "1:05" from a minute up. Counting down rounds up; counting up, down. */
function clockText(ms: number, countingUp = false): string {
  const s = countingUp ? Math.floor(ms / 1000) : Math.ceil(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** What each seat took from the pots, splitting odd chips the way the server does. */
function winnings(pots: { amount: number; seats: number[] }[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const p of pots) {
    const share = Math.floor(p.amount / p.seats.length);
    const odd = p.amount % p.seats.length;
    p.seats.forEach((seat, i) => out.set(seat, (out.get(seat) ?? 0) + share + (i < odd ? 1 : 0)));
  }
  return out;
}

/** "Pocket jacks", "A-K suited", "9-7 offsuit". */
function preflopLabel(cards: number[]): string {
  if (cards.length !== 2) return '';
  const [a, b] = [...cards].sort((x, y) => y - x);
  if (Math.floor(a / 4) === Math.floor(b / 4)) {
    const names = ['twos', 'threes', 'fours', 'fives', 'sixes', 'sevens', 'eights', 'nines', 'tens', 'jacks', 'queens', 'kings', 'aces'];
    return `Pocket ${names[Math.floor(a / 4)]}`;
  }
  return `${rankLabel(a)}-${rankLabel(b)} ${suitOf(a) === suitOf(b) ? 'suited' : 'offsuit'}`;
}

/** The server's clock, ticking while something on screen counts down. */
function useServerNow(active: boolean, offset: number): number {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    if (!active) return;
    const update = () => setNow(Date.now() + offset);
    const first = setTimeout(update, 0);
    const timer = setInterval(update, 250);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [active, offset]);
  return now;
}

/**
 * When everyone is all-in, the server deals the rest of the board at once.
 * Reveal it a street a second, the way it would come at a real table -- the
 * first board, then the second if it was run twice -- and hold the result
 * back until it's all out.
 */
function useRunout(state: PokerTableState): { count1: number; count2: number; done: boolean } {
  const r = state.phase === 'showdown' ? state.lastResult : null;
  const from = r && r.runoutFrom !== null && r.runoutFrom < 5 ? r.runoutFrom : null;
  const twice = Boolean(r?.twice);
  const key = from !== null ? `${state.id}:${r!.handNo}` : null;
  const [step, setStep] = useState<{ key: string | null; n: number }>({ key: null, n: 0 });

  // The streets still to come, as board sizes: from the flop, 3 then 4 then 5.
  const streets = from === 0 ? [3, 4, 5] : from === 3 ? [4, 5] : [5];
  const total = twice ? streets.length * 2 : streets.length;

  useEffect(() => {
    if (key === null) return;
    // Until the first step lands, the counts below fall back to the start.
    const timers = Array.from({ length: total }, (_, i) => setTimeout(() => setStep({ key, n: i + 1 }), 1000 * (i + 1)));
    return () => timers.forEach(clearTimeout);
  }, [key, total]);

  if (key === null || from === null) return { count1: 5, count2: 5, done: true };
  const n = step.key === key ? step.n : 0;
  const first = streets.length;
  const count1 = n === 0 ? from : streets[Math.min(n, first) - 1];
  const count2 = !twice ? 0 : n <= first ? from : streets[n - first - 1];
  return { count1, count2, done: n >= total };
}

/** Keep the screen on while sitting at the table (see device.ts). */
function useKeepScreenOn(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    return keepScreenOn();
  }, [on]);
}

/**
 * A chime and a buzz when it becomes your turn, or your call on running it
 * twice; and two low pips with five seconds left to act.
 */
function useTurnAlerts(me: PokerMe | null, deadline: number | null, now: number): void {
  const needed = Boolean(me?.isTurn || me?.canVote);
  const was = useRef(false);
  useEffect(() => {
    if (needed && !was.current) {
      chime('turn');
      buzz(140);
    }
    was.current = needed;
  }, [needed]);

  const hurried = useRef<number | null>(null);
  const hurry = Boolean(me?.isTurn) && deadline !== null && deadline - now <= 5_000 && deadline > now;
  useEffect(() => {
    if (hurry && hurried.current !== deadline) {
      hurried.current = deadline;
      chime('hurry');
      buzz([60, 80, 60]);
    }
  }, [hurry, deadline]);
}

// ---------------------------------------------------------------------------
// Things moving on the table (see fx.ts for what moves when)
// ---------------------------------------------------------------------------

/** The phone asks for less motion: things just appear where they end up. */
function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

const NO_FX: TableFx = { flights: [], cues: [], deal: null, board: null };

interface LiveFx {
  /** Everything still in the air. */
  flights: Flight[];
  deal: TableFx['deal'];
  board: TableFx['board'];
  /** False on the table's first showing: what's there already doesn't move. */
  live: boolean;
}

/**
 * What's moving on the table: worked out once for each new state against
 * the one before, with everything still in flight kept going (a new move
 * doesn't cut the last one short), and the sounds going off as things land.
 * The pot goes to its winners once the result is on screen.
 */
function useTableFx(state: PokerTableState, geo: Geometry, result: PokerResult | null): LiveFx {
  const prev = useRef<PokerTableState | null>(null);
  const fx = useMemo(() => {
    const next = tableFx(prev.current, state, geo);
    // Less motion still keeps the sounds.
    return reducedMotion() ? { ...NO_FX, cues: next.cues } : next;
    // Once per state: `prev` is the one before it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, geo]);
  const live = prev.current !== null;
  useEffect(() => {
    prev.current = state;
  }, [state]);

  const [flights, setFlights] = useState<(Flight & { until: number })[]>([]);
  const timers = useRef(new Set<number>());
  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      fn();
    }, ms);
    timers.current.add(id);
  }, []);
  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((id) => clearTimeout(id));
  }, []);

  const launch = useCallback(
    (more: Flight[], cues: Cue[]) => {
      const now = performance.now();
      if (more.length > 0) {
        const stamped = more.map((f) => ({ ...f, until: now + f.delay + f.duration + 80 }));
        setFlights((fs) => {
          const have = new Set(fs.map((f) => f.id));
          return [...fs.filter((f) => f.until > now), ...stamped.filter((f) => !have.has(f.id))];
        });
        const last = Math.max(...stamped.map((f) => f.until)) - now;
        later(() => setFlights((fs) => fs.filter((f) => f.until > performance.now())), last + 30);
      }
      for (const c of cues) later(() => sfx(c.sound), c.delay);
    },
    [later],
  );

  // Before the screen is painted, so nothing shows in its final place first.
  useLayoutEffect(() => {
    if (fx.flights.length > 0 || fx.cues.length > 0) launch(fx.flights, fx.cues);
  }, [fx, launch]);

  // The pot to its winners -- for a hand this phone watched being played,
  // not one that was already over when the table opened.
  const playing = useRef<number | null>(null);
  useEffect(() => {
    if (IN_PLAY.has(state.phase)) playing.current = state.handNo;
  }, [state]);
  const paid = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!result || paid.current === result.handNo) return;
    paid.current = result.handNo;
    if (playing.current !== result.handNo) return;
    const won = winFx(result, geo, 380, state.me?.seat ?? null);
    launch(reducedMotion() ? [] : won.flights, won.cues);
  }, [result, geo, launch, state.me?.seat]);

  return { flights, deal: fx.deal, board: fx.board, live };
}

/** A number that counts its way to each new value instead of jumping. */
function useTween(value: number, ms = 450): number {
  const [shown, setShown] = useState(value);
  const current = useRef(value);
  const still = reducedMotion();
  useEffect(() => {
    const from = current.current;
    if (from === value) return;
    if (still) {
      current.current = value;
      return;
    }
    const start = performance.now();
    let frame = 0;
    const step = (t: number) => {
      const p = Math.min(1, Math.max(0, (t - start) / ms));
      const v = Math.round(from + (value - from) * (1 - Math.pow(1 - p, 3)));
      current.current = v;
      setShown(v);
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, ms, still]);
  return still ? value : shown;
}

/** Cards and chips in the air, over everything else on the table. */
function FlightLayer({ flights }: { flights: Flight[] }) {
  return (
    <div className="pk-fx" aria-hidden="true">
      {flights.map((f) => (
        <div
          key={f.id}
          className={`pk-fly pk-fly-${f.kind}`}
          style={
            {
              '--fx': `${f.from.x}px`,
              '--fy': `${f.from.y}px`,
              '--tx': `${f.to.x}px`,
              '--ty': `${f.to.y}px`,
              '--delay': `${f.delay}ms`,
              '--dur': `${f.duration}ms`,
            } as CSSProperties
          }
        >
          {f.kind === 'chips' ? (
            <>
              <span className="pk-chip" />
              <span className="pk-chip" />
            </>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * A card that turns over as it arrives -- once, when it first appears on a
 * table that's already showing. Fixed when it mounts, so a card that was
 * there when the table opened stays still, and a re-render never sets one
 * off again.
 */
function FlipCard({
  flip,
  delay,
  ...card
}: { flip: boolean; delay: number } & Omit<Parameters<typeof PlayingCard>[0], 'className' | 'style'>) {
  const [motion] = useState(() => (flip && !reducedMotion() ? delay : null));
  return (
    <PlayingCard
      {...card}
      className={motion !== null ? 'pc-flip' : ''}
      style={motion !== null ? ({ '--delay': `${motion}ms` } as CSSProperties) : undefined}
    />
  );
}

/** A face-down card at someone's seat, there the moment the dealt card lands on it. */
function DealtCard({ land }: { land: number | undefined }) {
  const [delay] = useState(() => (land !== undefined && !reducedMotion() ? land : null));
  return (
    <PlayingCard
      size="sm"
      className={delay !== null ? 'pk-arrive' : ''}
      style={delay !== null ? ({ '--delay': `${delay}ms` } as CSSProperties) : undefined}
    />
  );
}

/** A bet in front of a player: each new amount pops up as its chips land. */
function BetPill({ pos, live, children }: { pos: Point; live: boolean; children: ReactNode }) {
  const [pop] = useState(() => live && !reducedMotion());
  return (
    <div className={`pk-bet ${pop ? 'pk-bet-in' : ''}`.trim()} style={at(pos)}>
      {children}
    </div>
  );
}

/** The dealer button and the blinds' markers, sliding on to the next players each hand. */
function Marker({ pos, className, label, children }: { pos: Point; className: string; label: string; children: ReactNode }) {
  return (
    <div className={className} style={at(pos)} role="img" aria-label={label}>
      {children}
    </div>
  );
}
