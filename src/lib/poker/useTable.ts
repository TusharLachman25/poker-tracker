import type { RealtimeChannel } from '@supabase/supabase-js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { client } from '../sync';
import { asPokerError, pokerApi, type Caller, type PokerError } from './api';
import { forgetSeatToken, hostToken, saveSeatToken, seatToken } from './seats';
import type { PokerAction, PokerSettings, PokerTableState, PokerTableSummary, PreAction } from './types';

/**
 * How often an open table asks "anything new?". The answer is a few bytes
 * when nothing has, and every phone asking is also what moves the game on
 * when someone's clock runs out (see poker.tick in schema.sql).
 */
const POLL_MS = 2000;
/** The lobby changes slowly. */
const LOBBY_POLL_MS = 8000;

export interface TableHandle {
  state: PokerTableState | null;
  /** Couldn't reach or read the table. The last good state stays on screen. */
  error: PokerError | null;
  /** The table turned down the last thing you tried, in words worth showing. */
  notice: string | null;
  clearNotice: () => void;
  busy: boolean;
  /** Server clock minus this phone's, so everyone's countdown agrees. */
  clockOffset: number;
  act: (action: PokerAction, amount?: number | null) => Promise<void>;
  sit: (seat: number, player: { id: string; name: string }) => Promise<void>;
  rebuy: () => Promise<void>;
  sitOut: (out: boolean) => Promise<void>;
  leave: () => Promise<void>;
  /** Answer "run it twice?". */
  vote: (twice: boolean) => Promise<void>;
  /** Line up an action for when your turn comes; null clears it. */
  preAction: (action: PreAction | null, amount?: number | null) => Promise<void>;
  /** Turn your cards over after the hand. */
  show: () => Promise<void>;
  /** After everyone folded: show everyone the rest of the board. */
  rabbit: () => Promise<void>;
  /** Another minute on your own clock. */
  extend: () => Promise<void>;
  /** Take over as host when the host has gone quiet. */
  claimHost: () => Promise<void>;
  // The host's controls.
  /** 30 seconds for whoever is thinking, with no more time to take. */
  callClock: () => Promise<void>;
  end: (on: boolean) => Promise<void>;
  pause: (paused: boolean) => Promise<void>;
  deal: () => Promise<void>;
  /** Resolves true once saved, false if the table turned it down (see `notice`). */
  saveSettings: (settings: Partial<PokerSettings>) => Promise<boolean>;
  refresh: () => Promise<void>;
}

/**
 * Keep one table live on screen.
 *
 * Changes arrive two ways: a nudge over Supabase Realtime from whichever phone
 * just acted, and a poll every couple of seconds. Realtime makes it instant;
 * the poll means the game still works without it.
 */
export function usePokerTable(tableId: string): TableHandle {
  const sync = useStore((s) => s.sync);
  const [state, setState] = useState<PokerTableState | null>(null);
  const [error, setError] = useState<PokerError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);

  const token = useRef<string | null>(sync ? seatToken(sync.ledgerId, tableId) : null);
  /** Set on the phone that opened the table. */
  const hostTok = useRef<string | null>(sync ? hostToken(sync.ledgerId, tableId) : null);
  const caller = useCallback((): Caller => ({ token: token.current, hostToken: hostTok.current }), []);
  const version = useRef<number | null>(null);
  const inFlight = useRef(false);
  const again = useRef(false);
  const channel = useRef<RealtimeChannel | null>(null);
  const subscribed = useRef(false);
  /** Something this phone asked for is still on its way. */
  const acting = useRef(false);

  /** Tell the other phones to look. */
  const nudge = useCallback(() => {
    if (!subscribed.current) return;
    void channel.current?.send({ type: 'broadcast', event: 'changed', payload: {} }).catch(() => {});
  }, []);

  /**
   * Take a state the server sent, unless it's out of date or was fetched for
   * a different seat than this phone now holds (a reply that crossed with
   * sitting down or leaving).
   */
  const accept = useCallback(
    (next: PokerTableState, sentWith: string | null, force = false): boolean => {
      if (sentWith !== token.current) return false;
      if (!force && version.current !== null && next.version < version.current) return false;
      version.current = next.version;
      setClockOffset(next.serverNow - Date.now());
      setState(next);
      setError(null);
      if (sentWith && !next.me && sync) {
        // The seat is gone: left, taken over from another phone, or the game ended.
        forgetSeatToken(sync.ledgerId, tableId);
        token.current = null;
      }
      return true;
    },
    [sync, tableId],
  );

  // The newest refresh, for timers and the realtime handler, which outlive
  // the render that set them up.
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const refresh = useCallback(async () => {
    if (!sync) return;
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    const sentWith = token.current;
    try {
      const res = await pokerApi.view(sync, tableId, caller(), version.current);
      if ('same' in res) {
        setError(null);
        // Nothing has happened, but the host may have gone quiet (or come back).
        setState((s) => (s && s.host.away !== res.hostAway ? { ...s, host: { ...s.host, away: res.hostAway } } : s));
      } else if (accept(res, sentWith)) {
        // This phone's poll moved the game on: let the others know.
        if (res.ticked) nudge();
      } else {
        again.current = true;
      }
    } catch (e) {
      setError(asPokerError(e));
    } finally {
      inFlight.current = false;
      if (again.current) {
        again.current = false;
        void refreshRef.current();
      }
    }
  }, [sync, tableId, accept, nudge, caller]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // Poll while the app is in front; catch up the moment it comes back.
  useEffect(() => {
    if (!sync) return;
    void refreshRef.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshRef.current();
    };
    const timer = setInterval(onVisible, POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [sync, tableId]);

  // Look again just after a clock runs out or the next deal is due, rather
  // than up to a poll later.
  const deadline = state?.deadline ?? null;
  const nextHandAt = state?.nextHandAt ?? null;
  useEffect(() => {
    const due = [deadline !== null ? deadline + 2_300 : null, nextHandAt !== null ? nextHandAt + 150 : null]
      .filter((t): t is number => t !== null)
      .map((t) => t - clockOffset - Date.now());
    if (due.length === 0) return;
    const wait = Math.max(0, Math.min(...due));
    const timer = setTimeout(() => void refreshRef.current(), wait);
    return () => clearTimeout(timer);
  }, [deadline, nextHandAt, clockOffset]);

  // Realtime: one channel per table, carrying nothing but "look now".
  useEffect(() => {
    if (!sync) return;
    let gone = false;
    let ch: RealtimeChannel | null = null;
    void client(sync)
      .then((c) => {
        if (gone) return;
        ch = c.channel(`poker-${tableId}`, { config: { broadcast: { self: false, ack: false } } });
        ch.on('broadcast', { event: 'changed' }, () => void refreshRef.current());
        ch.subscribe((status) => {
          subscribed.current = status === 'SUBSCRIBED';
        });
        channel.current = ch;
      })
      .catch(() => {
        // No realtime: the poll carries on regardless.
      });
    return () => {
      gone = true;
      subscribed.current = false;
      channel.current = null;
      if (ch) {
        const leaving = ch;
        void client(sync).then((c) => c.removeChannel(leaving)).catch(() => {});
      }
    };
  }, [sync, tableId]);

  /** Run something that changes the table, then show its result. */
  const perform = useCallback(
    async (fn: (t: string | null) => Promise<PokerTableState>) => {
      // A second tap before the button has had time to disable itself
      // would only be refused as "not your turn".
      if (!sync || acting.current) return;
      acting.current = true;
      setBusy(true);
      setNotice(null);
      const sentWith = token.current;
      try {
        const next = await fn(sentWith);
        accept(next, sentWith, true);
        nudge();
      } catch (e) {
        const err = asPokerError(e);
        if (err.kind === 'game') setNotice(err.message);
        else setError(err);
        void refreshRef.current();
      } finally {
        acting.current = false;
        setBusy(false);
      }
    },
    [sync, accept, nudge],
  );

  const act = useCallback(
    (action: PokerAction, amount: number | null = null) =>
      perform((t) => pokerApi.act(sync!, tableId, t ?? '', state?.handNo ?? 0, action, amount)),
    [perform, sync, tableId, state?.handNo],
  );

  const sit = useCallback(
    async (seat: number, player: { id: string; name: string }) => {
      if (!sync || acting.current) return;
      acting.current = true;
      setBusy(true);
      setNotice(null);
      try {
        const res = await pokerApi.sit(sync, tableId, seat, player);
        saveSeatToken(sync.ledgerId, tableId, res.token);
        token.current = res.token;
        accept(res.state, res.token, true);
        nudge();
      } catch (e) {
        const err = asPokerError(e);
        if (err.kind === 'game') setNotice(err.message);
        else setError(err);
      } finally {
        acting.current = false;
        setBusy(false);
      }
    },
    [sync, tableId, accept, nudge],
  );

  const leave = useCallback(async () => {
    if (!sync || !token.current || acting.current) return;
    acting.current = true;
    setBusy(true);
    setNotice(null);
    const sentWith = token.current;
    try {
      const next = await pokerApi.leave(sync, tableId, sentWith);
      forgetSeatToken(sync.ledgerId, tableId);
      token.current = null;
      accept(next, null, true);
      nudge();
    } catch (e) {
      const err = asPokerError(e);
      if (err.kind === 'game') setNotice(err.message);
      else setError(err);
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }, [sync, tableId, accept, nudge]);

  return {
    state,
    error,
    notice,
    clearNotice: useCallback(() => setNotice(null), []),
    busy,
    clockOffset,
    act,
    sit,
    leave,
    rebuy: useCallback(() => perform((t) => pokerApi.rebuy(sync!, tableId, t ?? '')), [perform, sync, tableId]),
    sitOut: useCallback(
      (out: boolean) => perform((t) => pokerApi.sitOut(sync!, tableId, t ?? '', out)),
      [perform, sync, tableId],
    ),
    vote: useCallback(
      (twice: boolean) => perform((t) => pokerApi.vote(sync!, tableId, t ?? '', twice)),
      [perform, sync, tableId],
    ),
    claimHost: useCallback(
      () => perform((t) => pokerApi.claimHost(sync!, tableId, t ?? '')),
      [perform, sync, tableId],
    ),
    preAction: useCallback(
      (action: PreAction | null, amount: number | null = null) =>
        perform((t) => pokerApi.preAction(sync!, tableId, t ?? '', action, amount)),
      [perform, sync, tableId],
    ),
    show: useCallback(() => perform((t) => pokerApi.show(sync!, tableId, t ?? '')), [perform, sync, tableId]),
    rabbit: useCallback(() => perform((t) => pokerApi.rabbit(sync!, tableId, t ?? '')), [perform, sync, tableId]),
    extend: useCallback(() => perform((t) => pokerApi.extend(sync!, tableId, t ?? '')), [perform, sync, tableId]),
    callClock: useCallback(
      () => perform(() => pokerApi.callClock(sync!, tableId, caller())),
      [perform, sync, tableId, caller],
    ),
    end: useCallback(
      (on: boolean) => perform(() => pokerApi.end(sync!, tableId, caller(), on)),
      [perform, sync, tableId, caller],
    ),
    pause: useCallback(
      (paused: boolean) => perform(() => pokerApi.pause(sync!, tableId, caller(), paused)),
      [perform, sync, tableId, caller],
    ),
    deal: useCallback(() => perform(() => pokerApi.deal(sync!, tableId, caller())), [perform, sync, tableId, caller]),
    saveSettings: useCallback(
      async (settings: Partial<PokerSettings>) => {
        if (!sync || acting.current) return false;
        acting.current = true;
        setBusy(true);
        setNotice(null);
        const sentWith = token.current;
        try {
          const next = await pokerApi.settings(sync, tableId, caller(), settings);
          accept(next, sentWith, true);
          nudge();
          return true;
        } catch (e) {
          const err = asPokerError(e);
          if (err.kind === 'game') setNotice(err.message);
          else setError(err);
          return false;
        } finally {
          acting.current = false;
          setBusy(false);
        }
      },
      [sync, tableId, caller, accept, nudge],
    ),
    refresh,
  };
}

/** The group's tables, kept fresh while the Play tab is open. */
export function usePokerLobby(): {
  tables: PokerTableSummary[] | null;
  error: PokerError | null;
  reload: () => Promise<void>;
} {
  const sync = useStore((s) => s.sync);
  const [tables, setTables] = useState<PokerTableSummary[] | null>(null);
  const [error, setError] = useState<PokerError | null>(null);

  const reload = useCallback(async () => {
    if (!sync) return;
    try {
      const res = await pokerApi.list(sync);
      setTables(res.tables);
      setError(null);
    } catch (e) {
      setError(asPokerError(e));
    }
  }, [sync]);

  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  useEffect(() => {
    if (!sync) return;
    void reloadRef.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void reloadRef.current();
    };
    const timer = setInterval(onVisible, LOBBY_POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [sync]);

  return { tables, error, reload };
}
