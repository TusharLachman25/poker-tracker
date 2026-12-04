import { useStore } from '../store';
import { syncNow } from '../useSync';
import { onlineSessionId, recordDelay, sessionFromTable } from './record';
import type { PokerTableSummary } from './types';

type Finished = Parameters<typeof sessionFromTable>[0];

/** Games this phone has already lined up to record, so each is handled once. */
const scheduled = new Set<string>();

/** How long after a game ends a phone may still file it. */
const FILE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Make sure a finished online game ends up in Sessions, exactly once.
 *
 * Safe to call as often as you like, from the lobby or the table. The actual
 * write is delayed for everyone but one player (see `recordDelay`), and done
 * only if a sync shows nobody else has done it first.
 */
export function recordWhenFinished(t: Finished & Pick<PokerTableSummary, 'entries'>): void {
  if (!t.closedAt || scheduled.has(t.id)) return;
  // The Play tab lists a month of finished games, and long before then every
  // phone has filed it. Past that, a deletion's marker in the ledger may have
  // been tidied away, so filing an old game now could bring a deleted one back.
  if (Date.now() - t.closedAt > FILE_WITHIN_MS) return;
  const session = sessionFromTable(t);
  if (!session) return;
  const { ledger, whoAmI, sync } = useStore.getState();
  if (!sync || ledger.sessions.some((s) => s.id === onlineSessionId(t.id))) return;

  scheduled.add(t.id);
  setTimeout(async () => {
    // Pick up the session if another phone has already recorded it.
    await syncNow();
    if (useStore.getState().recordOnlineGame(session)) void syncNow();
  }, recordDelay(t, whoAmI));
}
