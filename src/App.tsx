import { lazy, Suspense } from 'react';
import { HashRouter, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { CardsIcon, CashIcon, ChipIcon, GearIcon, PeopleIcon, PlusIcon, SyncIcon, TrophyIcon } from './components/icons';
import { useStore } from './lib/store';
import { syncNow, useSyncEngine } from './lib/useSync';
import { Activity } from './screens/Activity';
import { Leaderboard } from './screens/Leaderboard';
import { Payments } from './screens/Payments';
import { PlayerDetail } from './screens/PlayerDetail';
import { Players } from './screens/Players';
import { SessionEditor } from './screens/SessionEditor';
import { Sessions } from './screens/Sessions';
import { Settings } from './screens/Settings';

// Online play is loaded when first opened, so the tracker itself stays as
// quick to start as it was.
const Play = lazy(() => import('./screens/Play').then((m) => ({ default: m.Play })));
const PokerTable = lazy(() => import('./screens/PokerTable').then((m) => ({ default: m.PokerTable })));

export default function App() {
  return (
    <HashRouter>
      <Shell />
    </HashRouter>
  );
}

/** The table takes the whole screen: no top bar, no tabs. */
const isTableRoute = (pathname: string) => /^\/play\/.+/.test(pathname);

function Shell() {
  // Mounted once, at the root, so the whole app shares one sync loop.
  useSyncEngine();
  const { pathname } = useLocation();

  return (
    <div className="app">
      <TopBar />
      <Suspense fallback={<div className="page"><p className="hint">Loading…</p></div>}>
        <Routes>
          <Route path="/" element={<Leaderboard />} />
          <Route path="/sessions" element={<Sessions />} />
          <Route path="/sessions/:id" element={<SessionEditor />} />
          <Route path="/play" element={<Play />} />
          <Route path="/play/:id" element={<PokerTable />} />
          <Route path="/payments" element={<Payments />} />
          <Route path="/players" element={<Players />} />
          <Route path="/players/:id" element={<PlayerDetail />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="*" element={<Leaderboard />} />
        </Routes>
      </Suspense>
      {isTableRoute(pathname) ? null : <TabBar />}
    </div>
  );
}

const TITLES: Record<string, string> = {
  '/': 'Leaderboard',
  '/sessions': 'Sessions',
  '/play': 'Play online',
  '/payments': 'Payments',
  '/players': 'Players',
  '/settings': 'Settings',
};

function TopBar() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const groupName = useStore((s) => s.ledger.settings.groupName);
  const syncState = useStore((s) => s.syncState);

  // Detail and editor screens carry their own header.
  const isDetail =
    /^\/(sessions|players)\/.+/.test(pathname) || pathname === '/activity' || isTableRoute(pathname);
  if (isDetail) return null;

  const title = TITLES[pathname] ?? 'Leaderboard';
  const showAdd = pathname === '/' || pathname === '/sessions';

  return (
    <header className="topbar">
      <div className="grow" style={{ minWidth: 0 }}>
        <h1 className="truncate">{title}</h1>
        <div className="sub truncate">{groupName}</div>
      </div>

      {syncState !== 'off' ? (
        <button
          className="btn btn-ghost btn-icon"
          onClick={() => void syncNow()}
          aria-label="Sync now"
          title={syncState === 'error' ? 'Sync failed — tap to retry' : 'Sync now'}
          style={{ color: syncState === 'error' ? 'var(--loss)' : 'var(--text-faint)' }}
        >
          <SyncIcon className={syncState === 'syncing' ? 'spin' : ''} />
        </button>
      ) : null}

      {showAdd ? (
        <button
          className="btn btn-primary btn-icon"
          onClick={() => navigate('/sessions/new')}
          aria-label="Log a session"
        >
          <PlusIcon />
        </button>
      ) : null}
    </header>
  );
}

const TABS = [
  { to: '/', label: 'Standings', Icon: TrophyIcon },
  { to: '/sessions', label: 'Sessions', Icon: CardsIcon },
  { to: '/play', label: 'Play', Icon: ChipIcon },
  { to: '/payments', label: 'Payments', Icon: CashIcon },
  { to: '/players', label: 'Players', Icon: PeopleIcon },
  { to: '/settings', label: 'Settings', Icon: GearIcon },
];

function TabBar() {
  return (
    <nav className="tabs">
      {TABS.map(({ to, label, Icon }) => (
        <NavLink
          key={to}
          to={to}
          end={to === '/'}
          className={({ isActive }) => `tab ${isActive ? 'active' : ''}`.trim()}
        >
          <Icon />
          <span>{label}</span>
        </NavLink>
      ))}
    </nav>
  );
}
