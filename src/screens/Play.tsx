import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Avatar, EmptyState, Sheet, formatDate } from '../components/ui';
import { CheckIcon, ChevronIcon, ChipIcon, PlusIcon, TrashIcon } from '../components/icons';
import { TableSettingsForm } from '../components/TableSettingsForm';
import { isoDate } from '../lib/dates';
import { money } from '../lib/money';
import { pokerApi, asPokerError } from '../lib/poker/api';
import { blindsLabel, onlineSessionId, parseStakes, sessionFromTable } from '../lib/poker/record';
import { recordWhenFinished } from '../lib/poker/recorder';
import { saveHostToken } from '../lib/poker/seats';
import { usePokerLobby } from '../lib/poker/useTable';
import type { PokerSettings, PokerTableSummary } from '../lib/poker/types';
import { useStore } from '../lib/store';
import { syncNow } from '../lib/useSync';

/** The Play tab: the group's tables, and the way into one. */
export function Play() {
  const sync = useStore((s) => s.sync);
  if (!sync) {
    return (
      <div className="page">
        <EmptyState
          icon={<ChipIcon className="empty-glyph" />}
          title="Play online with your group"
          body="Real No-Limit Hold'em, dealt by your group's server, with every result landing in Sessions. It runs through the shared ledger, so switch on sharing first."
          action={
            <Link className="btn btn-primary" to="/settings">
              Set up sharing
            </Link>
          }
        />
      </div>
    );
  }
  return <Lobby />;
}

function Lobby() {
  const navigate = useNavigate();
  const { tables, error, reload } = usePokerLobby();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<PokerTableSummary | null>(null);
  const sessions = useStore((s) => s.ledger.sessions);
  const currency = useStore((s) => s.ledger.settings.currency);
  const identified = useStore((s) => s.ledger.players.some((p) => p.id === s.whoAmI && !p.deleted));

  const open = useMemo(() => (tables ?? []).filter((t) => !t.closedAt), [tables]);
  // A game deleted -- here, or from Sessions -- is gone from the list too.
  const finished = useMemo(
    () =>
      (tables ?? []).filter(
        (t) => t.closedAt && t.handNo > 0 && !sessions.some((s) => s.id === onlineSessionId(t.id) && s.deleted),
      ),
    [tables, sessions],
  );

  // Any finished game that isn't in Sessions yet gets recorded.
  useEffect(() => {
    for (const t of finished) recordWhenFinished(t);
  }, [finished]);

  return (
    <div className="page">
      {error ? (
        <div className={`banner ${error.kind === 'network' ? 'banner-warn' : 'banner-error'}`} style={{ marginBottom: 12 }}>
          <span>{error.kind === 'network' ? '📶' : '⚠️'}</span>
          <span>{error.message}</span>
        </div>
      ) : null}

      {/* Until the group's database can answer, there's nothing to list. */}
      {error?.kind === 'setup' || error?.kind === 'auth' ? null : (
        <>
          <IdentityCard />

          <div className="section-label">Tables</div>
          {tables === null ? (
            <p className="hint" style={{ margin: '0 2px' }}>
              Looking for tables…
            </p>
          ) : open.length === 0 ? (
            <div className="card card-pad">
              <p style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--text-dim)' }}>
                No tables open right now. Start one and your friends will see it here.
              </p>
            </div>
          ) : (
            <div className="stack-sm">
              {open.map((t) => (
                <TableCard key={t.id} table={t} currency={currency} />
              ))}
            </div>
          )}

          <button
            className="btn btn-primary btn-block"
            style={{ marginTop: 12 }}
            onClick={() => setCreating(true)}
            disabled={!identified}
          >
            <PlusIcon />
            Start a table
          </button>
          {!identified ? (
            <p className="hint center" style={{ marginTop: 6 }}>
              Choose who you are above first: whoever starts a table hosts it.
            </p>
          ) : null}
        </>
      )}

      {finished.length > 0 ? (
        <>
          <div className="section-label">Finished games</div>
          <div className="card">
            {finished.slice(0, 12).map((t) => (
              <FinishedRow
                key={t.id}
                table={t}
                recorded={sessions.some((s) => s.id === onlineSessionId(t.id) && !s.deleted)}
                currency={currency}
                onDelete={() => setDeleting(t)}
              />
            ))}
          </div>
        </>
      ) : null}

      <p className="hint center" style={{ marginTop: 20 }}>
        Cards are dealt by your group&apos;s server, so nobody can see a hand that isn&apos;t
        theirs. When a game ends, it&apos;s added to Sessions for everyone.
      </p>

      {deleting ? (
        <DeleteGameSheet
          table={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void reload();
          }}
        />
      ) : null}

      {creating ? (
        <CreateTableSheet
          count={open.length}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            void reload();
            navigate(`/play/${id}`);
          }}
        />
      ) : null}
    </div>
  );
}

/** Sitting down needs to know which player this phone belongs to. */
function IdentityCard() {
  const players = useStore((s) => s.ledger.players);
  const whoAmI = useStore((s) => s.whoAmI);
  const setWhoAmI = useStore((s) => s.setWhoAmI);
  const addPlayer = useStore((s) => s.addPlayer);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');

  const active = players.filter((p) => !p.deleted);
  if (active.some((p) => p.id === whoAmI)) return null;

  return (
    <div className="card card-pad stack-sm" style={{ marginBottom: 4 }}>
      <div style={{ fontWeight: 650, fontSize: 15 }}>Who&apos;s playing on this phone?</div>
      <p className="hint">Your results at the table go on this player in the group&apos;s standings.</p>
      {!adding ? (
        <>
          <select
            className="input"
            value=""
            onChange={(e) => {
              if (e.target.value === '+') setAdding(true);
              else if (e.target.value) setWhoAmI(e.target.value);
            }}
            aria-label="Which player you are"
          >
            <option value="">Choose your name</option>
            {active.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="+">I&apos;m not on the list…</option>
          </select>
        </>
      ) : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            const p = addPlayer(name.trim());
            setWhoAmI(p.id);
            setAdding(false);
            setName('');
          }}
        >
          <input
            className="input grow"
            placeholder="Your name"
            autoFocus
            autoCapitalize="words"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="btn btn-primary" type="submit" disabled={!name.trim()}>
            Add me
          </button>
        </form>
      )}
    </div>
  );
}

function TableCard({ table: t, currency }: { table: PokerTableSummary; currency: string }) {
  const players = useStore((s) => s.ledger.players);
  const whoAmI = useStore((s) => s.whoAmI);
  const colorOf = (id: string) => players.find((p) => p.id === id)?.color ?? '#5d7a73';
  const playing = t.phase !== 'waiting' && t.handNo > 0;
  // Sitting here but looking at the lobby: your clock still runs at the table.
  const mine = Boolean(whoAmI) && t.seated.some((s) => s.playerId === whoAmI);
  // The house rules worth knowing before sitting down.
  const rules = [
    t.smallBlind === 0 ? 'Single blind' : null,
    t.anyRaise ? 'Any raise' : null,
    t.runTwice ? 'Run it twice' : null,
    t.rabbitHunt === 'always' ? 'Shows the rest of the board' : t.rabbitHunt === 'ask' ? 'Rest of the board on request' : null,
    t.autoDeal ? null : 'Host deals',
  ].filter((r): r is string => r !== null);

  return (
    <Link className="card card-pad" to={`/play/${t.id}`}>
      <div className="row-between">
        <div className="grow" style={{ minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 650 }} className="truncate">
            {t.name}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 2 }} className="truncate">
            {blindsLabel(t, currency)} · {money(t.buyIn, currency)} buy-in
            {t.hostName ? ` · hosted by ${t.hostName}` : ''}
          </div>
        </div>
        <ChevronIcon />
      </div>
      <div className="row" style={{ marginTop: 10, gap: 8 }}>
        <div className="pk-avatars">
          {t.seated.slice(0, 6).map((s) => (
            <Avatar key={s.seat} name={s.name} color={colorOf(s.playerId)} size="sm" />
          ))}
        </div>
        <span className="grow" style={{ fontSize: 12.5, color: 'var(--text-dim)' }}>
          {t.seated.length === 0
            ? 'Nobody sitting yet'
            : `${t.seated.length} of ${t.maxSeats} seats`}
        </span>
        <span className={`pill ${playing && !t.paused ? 'pill-win' : ''}`}>
          {t.paused ? 'Paused' : playing ? `Hand #${t.handNo}` : 'Waiting'}
        </span>
      </div>
      {rules.length > 0 ? (
        <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
          {rules.map((r) => (
            <span key={r} className="pill">
              {r}
            </span>
          ))}
        </div>
      ) : null}
      {mine ? (
        <div className="banner banner-warn" style={{ marginTop: 10, padding: '8px 11px' }}>
          <span>🪑</span>
          <span>You&apos;re sitting here. Head back in, or your turns will time out.</span>
        </div>
      ) : null}
    </Link>
  );
}

function FinishedRow({
  table: t,
  recorded,
  currency,
  onDelete,
}: {
  table: PokerTableSummary;
  recorded: boolean;
  currency: string;
  onDelete: () => void;
}) {
  const results = [...t.entries]
    .map((e) => ({ name: e.name, net: e.cashedOut - e.boughtIn }))
    .sort((a, b) => b.net - a.net);
  const top = results[0];

  const body = (
    <>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="lb-name">{t.name}</div>
        <div className="lb-meta truncate">
          {formatDate(isoDate(t.startedAt ?? t.createdAt))} · {t.handNo} hand{t.handNo === 1 ? '' : 's'}
          {top && top.net > 0 ? ` · ${top.name} ${money(top.net, currency)} up` : ''}
        </div>
      </div>
      {recorded ? (
        <span className="pill pill-win">
          <CheckIcon className="pk-pill-icon" /> In Sessions
        </span>
      ) : (
        <span className="pill">Recording…</span>
      )}
    </>
  );

  return (
    <div className="lb-row pk-finished">
      {recorded ? (
        <Link className="pk-finished-main" to={`/sessions/${onlineSessionId(t.id)}`}>
          {body}
        </Link>
      ) : (
        <div className="pk-finished-main" style={{ cursor: 'default' }}>
          {body}
        </div>
      )}
      <button className="btn btn-ghost btn-icon pk-finished-delete" aria-label={`Delete ${t.name}`} onClick={onDelete}>
        <TrashIcon />
      </button>
    </div>
  );
}

/**
 * Deleting a finished game, everywhere: the table from the server, and its
 * night from the books -- Sessions, the leaderboard, the stats and the
 * payments plan -- for the whole group.
 */
function DeleteGameSheet({
  table: t,
  onClose,
  onDeleted,
}: {
  table: PokerTableSummary;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const sync = useStore((s) => s.sync);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const remove = async () => {
    if (!sync || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await pokerApi.deleteTable(sync, t.id);
      // Out of the books: the night as filed, or as it would have been.
      const { ledger, deleteOnlineGame } = useStore.getState();
      const session = ledger.sessions.find((s) => s.id === onlineSessionId(t.id)) ?? sessionFromTable(t);
      if (session) deleteOnlineGame(session);
      void syncNow();
      onDeleted();
    } catch (e) {
      setProblem(asPokerError(e).message);
      setBusy(false);
    }
  };

  return (
    <Sheet title={`Delete ${t.name}?`} onClose={onClose}>
      <p style={{ fontSize: 14, lineHeight: 1.6, color: 'var(--text-dim)', marginBottom: 10 }}>
        The game comes off the leaderboard, the player stats and the payments plan, and out of
        Sessions, for everyone in the group. Its hand history goes too. This can&apos;t be undone.
      </p>
      <p style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text-faint)', marginBottom: 18 }}>
        Anything already paid to settle up for it stays recorded as a payment.
      </p>
      {problem ? (
        <div className="banner banner-error" style={{ marginBottom: 12 }}>
          <span>{problem}</span>
        </div>
      ) : null}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn grow" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className="btn btn-danger grow" onClick={() => void remove()} disabled={busy}>
          {busy ? 'Deleting…' : 'Delete game'}
        </button>
      </div>
    </Sheet>
  );
}

function CreateTableSheet({
  count,
  onClose,
  onCreated,
}: {
  count: number;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const sync = useStore((s) => s.sync);
  const settings = useStore((s) => s.ledger.settings);
  const groupSize = useStore((s) => s.ledger.players.filter((p) => !p.deleted && !p.ghostedAt).length);
  const me = useStore((s) => s.ledger.players.find((p) => p.id === s.whoAmI && !p.deleted));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // The group's own stakes and buy-in to start from, and room for the whole
  // group without a ring of empty seats.
  const blinds = parseStakes(settings.defaultStakes);
  const initial: PokerSettings = {
    name: count === 0 ? 'Main table' : `Table ${count + 1}`,
    smallBlind: blinds.small,
    bigBlind: blinds.big,
    buyIn: settings.defaultBuyIn >= blinds.big ? settings.defaultBuyIn : blinds.big * 100,
    maxSeats: Math.min(9, Math.max(6, groupSize)),
    turnSeconds: 30,
    anyRaise: false,
    runTwice: true,
    autoDeal: true,
    dealDelay: 5,
    rabbitHunt: 'never',
  };

  async function create(s: PokerSettings) {
    if (!sync || !me) return;
    setBusy(true);
    setError('');
    try {
      const { id, hostToken } = await pokerApi.create(sync, s, { id: me.id, name: me.name });
      saveHostToken(sync.ledgerId, id, hostToken);
      onCreated(id);
    } catch (e) {
      setError(asPokerError(e).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Start a table" onClose={onClose}>
      <p className="hint" style={{ marginTop: -6, marginBottom: 14 }}>
        You&apos;ll host it: you can change any of this while you play, and only you can deal or end the game.
      </p>
      <TableSettingsForm initial={initial} submitLabel="Start table" busy={busy} error={error} onSubmit={(s) => void create(s)} />
    </Sheet>
  );
}
