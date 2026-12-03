import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Avatar, Money, Sheet } from '../components/ui';
import { BackIcon, DotsIcon, TrophyIcon } from '../components/icons';
import { CardSlot, PlayingCard } from '../components/PlayingCard';
import { TableSettingsForm } from '../components/TableSettingsForm';
import { money, parseMoney, toInput } from '../lib/money';
import { rankLabel, suitOf } from '../lib/poker/cards';
import { buzz, chime, keepScreenOn, setSoundEnabled, soundEnabled, unlockSound } from '../lib/poker/device';
import { describeEvent, lastActions } from '../lib/poker/log';
import { blindsLabel, chipStep, onlineSessionId, raisePresets, summaryOf } from '../lib/poker/record';
import { recordWhenFinished } from '../lib/poker/recorder';
import {
  BETTING,
  IN_PLAY,
  type PokerMe,
  type PokerPot,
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
  const now = useServerNow(state.deadline !== null || state.nextHandAt !== null, table.clockOffset);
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
  const bySeat = new Map(state.seats.map((s) => [s.seat, s]));
  const board1 = (result ? result.board : state.board).slice(0, runout.count1);
  const board2 = result?.twice ? result.board2.slice(0, runout.count2) : null;
  const highestSeat = Math.max(-1, ...state.seats.map((s) => s.seat));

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

        <div className="pk-area">
          <div className="pk-felt" />

          {Array.from({ length: n }, (_, seatNo) => {
            const pos = seatPosition((seatNo - base + n) % n, n);
            const s = bySeat.get(seatNo);
            if (!s) {
              return (
                <div key={seatNo} className="pk-seat pk-seat-empty" style={{ left: `${pos.x}%`, top: `${pos.y}%` }}>
                  {canSit && state.seats.length < n ? (
                    <button
                      className="pk-empty"
                      aria-label={`Sit in seat ${seatNo + 1}`}
                      onClick={() => player && void table.sit(seatNo, { id: player.id, name: player.name })}
                    >
                      Sit
                    </button>
                  ) : (
                    <span className="pk-empty pk-empty-faint" aria-hidden="true" />
                  )}
                </div>
              );
            }
            const isTurn = betting && state.toAct === seatNo;
            return (
              <SeatView
                key={seatNo}
                seat={s}
                pos={pos}
                color={colorOf(s.playerId)}
                isTurn={isTurn}
                timeLeft={isTurn && state.deadline !== null ? state.deadline - now : null}
                turnMs={state.turnSeconds * 1000}
                showBacks={(betting || deciding) && s.inHand && !s.folded && !s.isMe && !faceUp.has(seatNo)}
                shownCards={!s.isMe ? (faceUp.get(seatNo) ?? null) : null}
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
                .map((s) => {
                  const pos = betPosition((s.seat - base + n) % n, n);
                  return (
                    <div key={`bet-${s.seat}`} className="pk-bet" style={{ left: `${pos.x}%`, top: `${pos.y}%` }}>
                      <span className="pk-chip" aria-hidden="true" />
                      {money(s.bet, currency)}
                    </div>
                  );
                })
            : null}

          {state.button !== null && state.phase !== 'waiting' && bySeat.has(state.button) ? (
            (() => {
              const pos = dealerPosition((state.button - base + n) % n, n);
              return (
                <div className="pk-dealer" style={{ left: `${pos.x}%`, top: `${pos.y}%` }} aria-label="Dealer button">
                  D
                </div>
              );
            })()
          ) : null}

          <div className={`pk-center ${board2 ? 'pk-center-twice' : ''}`.trim()}>
            <Board cards={board1} handNo={state.handNo} label={board2 ? '1' : null} />
            {board2 ? <Board cards={board2} handNo={state.handNo} label="2" keyPrefix="r2" /> : null}
            {(betting || deciding) && state.pot > 0 ? (
              <div className="pk-pot">
                Pot <Money cents={state.pot} colored={false} />
              </div>
            ) : null}
            <div className="pk-status" aria-live="polite">
              <StatusLine state={state} runoutDone={runout.done} now={now} currency={currency} />
            </div>
          </div>
        </div>

        {table.notice ? (
          <button className="pk-notice" onClick={table.clearNotice}>
            {table.notice}
          </button>
        ) : null}

        {me && mySeat ? <Hero state={state} me={me} seat={mySeat} now={now} currency={currency} /> : null}

        {me?.canShow ? (
          <div className="pk-actions pk-showbar">
            <button className="btn" disabled={table.busy} onClick={() => void table.show()}>
              Show your cards
            </button>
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

/** Five slots of board; `label` numbers the boards when it's run twice. */
function Board({
  cards,
  handNo,
  label,
  keyPrefix = 'r1',
}: {
  cards: number[];
  handNo: number;
  label: string | null;
  keyPrefix?: string;
}) {
  return (
    <div className="pk-board">
      {label ? <span className="pk-board-label">{label}</span> : null}
      {[0, 1, 2, 3, 4].map((i) =>
        cards[i] !== undefined ? (
          <PlayingCard key={`${keyPrefix}-${handNo}-${i}`} card={cards[i]} />
        ) : (
          <CardSlot key={`${keyPrefix}-slot-${i}`} />
        ),
      )}
    </div>
  );
}

function SeatView({
  seat: s,
  pos,
  color,
  isTurn,
  timeLeft,
  turnMs,
  showBacks,
  shownCards,
  won,
  action,
  vote,
  isHost,
  offline,
  currency,
}: {
  seat: PokerSeat;
  pos: { x: number; y: number };
  color: string;
  isTurn: boolean;
  timeLeft: number | null;
  turnMs: number;
  showBacks: boolean;
  shownCards: number[] | null;
  won: number;
  action: string | null;
  /** Their answer to "run it twice?": undefined when nothing is being decided. */
  vote: boolean | null | undefined;
  isHost: boolean;
  offline: boolean;
  currency: string;
}) {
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
    : s.leaving ? { text: 'Left' }
    : s.allIn && s.inHand && !s.folded ? { text: 'All-in', tone: 'allin' }
    : action ? { text: action, tone: action === 'Fold' ? 'fold' : undefined }
    : s.sittingOut ? { text: 'Sitting out' }
    : offline && !s.isMe ? { text: 'Offline' }
    : s.stack === 0 && !s.inHand ? { text: 'Busted' }
    : null;

  const fraction = timeLeft === null ? 0 : Math.max(0, Math.min(1, timeLeft / turnMs));

  return (
    <div className={cls} style={{ left: `${pos.x}%`, top: `${pos.y}%` }}>
      <div className="pk-seat-cards">
        {shownCards
          ? shownCards.map((c, i) => <PlayingCard key={i} card={c} size="sm" glow={won > 0} />)
          : showBacks
            ? [0, 1].map((i) => <PlayingCard key={i} size="sm" />)
            : null}
      </div>
      <div className="pk-plate">
        <Avatar name={s.name} color={color} size="sm" />
        <div style={{ minWidth: 0 }}>
          <div className="pk-name">
            {s.isMe ? 'You' : s.name}
            {isHost ? <span className="pk-crown" title="Host" aria-label="Host"> ★</span> : null}
          </div>
          <div className="pk-stack">{money(s.stack, currency)}</div>
        </div>
        {isTurn ? (
          <div className={`pk-timer ${fraction < 0.25 ? 'low' : ''}`}>
            <i style={{ width: `${fraction * 100}%` }} />
          </div>
        ) : null}
      </div>
      {tag ? <div className={`pk-tag ${tag.tone ? `pk-tag-${tag.tone}` : ''}`}>{tag.text}</div> : null}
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
    return actor.isMe ? <strong className="pk-yours">Your turn</strong> : <>Waiting for <strong>{actor.name}</strong></>;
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
  currency,
}: {
  state: PokerTableState;
  me: PokerMe;
  seat: PokerSeat;
  now: number;
  currency: string;
}) {
  const dealtIn = seat.inHand && me.cards !== null;
  const left = me.isTurn && state.deadline !== null ? Math.max(0, state.deadline - now) : null;
  const total = state.turnSeconds * 1000;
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
          me.cards!.map((c, i) => <PlayingCard key={`${state.handNo}-${i}`} card={c} size="lg" dim={seat.folded} />)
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
          <Money cents={seat.stack} colored={false} /> in front of you
          {seat.bet > 0 && BETTING.has(state.phase) ? <> · {money(seat.bet, currency)} bet</> : null}
        </div>
        {left !== null ? (
          <div className={`pk-turnbar ${left < total * 0.25 ? 'low' : ''}`} role="timer" aria-label={`${Math.ceil(left / 1000)} seconds left`}>
            <i style={{ width: `${Math.min(100, (left / total) * 100)}%` }} />
            <span>{Math.ceil(left / 1000)}s</span>
          </div>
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
      <div className="pk-actions">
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
          A sound when it&apos;s your turn, and as your time runs out. On iPhone the silent switch mutes it.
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
        {state.settings.turnSeconds}s to act ·{' '}
        {state.settings.anyRaise ? 'raises of any size' : 'standard minimum raise'} ·{' '}
        {state.settings.runTwice ? 'run it twice allowed' : 'no running it twice'} ·{' '}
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

/**
 * Seats round an ellipse, clockwise on screen from the bottom (the way the
 * deal goes), as percentages of the table area. `rel` 0 is the bottom.
 */
const RX = 41;
const RY = 41;

function angleOf(rel: number, n: number): number {
  return ((90 + (rel * 360) / n) * Math.PI) / 180;
}

function seatPosition(rel: number, n: number): { x: number; y: number } {
  const a = angleOf(rel, n);
  return { x: 50 + RX * Math.cos(a), y: 50 + RY * Math.sin(a) };
}

/** Bets sit between the seat and the middle, kept clear of the board. */
function betPosition(rel: number, n: number): { x: number; y: number } {
  const a = angleOf(rel, n);
  const sin = Math.sin(a);
  const x = 50 + RX * 0.62 * Math.cos(a);
  let y = 50 + RY * 0.6 * sin;
  // Seats level with the board would put their chips across it.
  if (Math.abs(sin) < 0.45) y += 13;
  return { x, y };
}

function dealerPosition(rel: number, n: number): { x: number; y: number } {
  const a = angleOf(rel, n) + 0.32;
  return { x: 50 + RX * 0.74 * Math.cos(a), y: 50 + RY * 0.72 * Math.sin(a) };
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
