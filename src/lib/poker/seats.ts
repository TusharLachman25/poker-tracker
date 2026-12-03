/**
 * The secret tokens this phone holds for tables: one per seat it's sitting
 * in (what lets it see its own cards and act for that seat), and one per
 * table it opened (what makes it the host). They live only here, on the
 * device, and never in the synced ledger.
 */

const SEATS_KEY = 'poker-tracker/poker-seats/v1';
const HOSTS_KEY = 'poker-tracker/poker-hosts/v1';
/** Tokens for tables long finished are dropped. */
const KEEP_MS = 1000 * 60 * 60 * 24 * 14;

type Saved = Record<string, { token: string; at: number }>;

const keyFor = (ledgerId: string, tableId: string) => `${ledgerId}:${tableId}`;

function read(store: string): Saved {
  try {
    const raw = localStorage.getItem(store);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Saved) : {};
  } catch {
    return {};
  }
}

function write(store: string, saved: Saved): void {
  try {
    localStorage.setItem(store, JSON.stringify(saved));
  } catch {
    // Private mode or full storage: the token still works until the app closes.
  }
}

function get(store: string, ledgerId: string, tableId: string): string | null {
  return read(store)[keyFor(ledgerId, tableId)]?.token ?? null;
}

function save(store: string, ledgerId: string, tableId: string, token: string): void {
  const now = Date.now();
  const saved = Object.fromEntries(
    Object.entries(read(store)).filter(([, v]) => v && now - v.at < KEEP_MS),
  );
  saved[keyFor(ledgerId, tableId)] = { token, at: now };
  write(store, saved);
}

function forget(store: string, ledgerId: string, tableId: string): void {
  const saved = read(store);
  delete saved[keyFor(ledgerId, tableId)];
  write(store, saved);
}

export const seatToken = (ledgerId: string, tableId: string) => get(SEATS_KEY, ledgerId, tableId);
export const saveSeatToken = (ledgerId: string, tableId: string, token: string) =>
  save(SEATS_KEY, ledgerId, tableId, token);
export const forgetSeatToken = (ledgerId: string, tableId: string) => forget(SEATS_KEY, ledgerId, tableId);

export const hostToken = (ledgerId: string, tableId: string) => get(HOSTS_KEY, ledgerId, tableId);
export const saveHostToken = (ledgerId: string, tableId: string, token: string) =>
  save(HOSTS_KEY, ledgerId, tableId, token);
