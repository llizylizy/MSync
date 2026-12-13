import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Camera,
  Disc3,
  LayoutDashboard,
  LogOut,
  Plug,
  RefreshCw,
  Table2,
  Users,
} from 'lucide-react';
import { api, type AuthStatus } from './lib/api';
import { LanguageSwitcher, useI18n } from './lib/i18n';
import { AccountsPage } from './pages/AccountsPage';
import { AuthPage } from './pages/AuthPage';
import { DashboardPage } from './pages/DashboardPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PluginsPage } from './pages/PluginsPage';
import { SnapshotsPage } from './pages/SnapshotsPage';
import { SongGridPage } from './pages/SongGridPage';
import { SyncRulesPage } from './pages/SyncRulesPage';

type TabId =
  | 'dashboard'
  | 'plugins'
  | 'accounts'
  | 'sync'
  | 'songs'
  | 'snapshots'
  | 'notifications';

const NAV_ITEMS: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'plugins', label: 'Plugins', icon: Plug },
  { id: 'accounts', label: 'Accounts', icon: Users },
  { id: 'sync', label: 'Sync Rules', icon: RefreshCw },
  { id: 'songs', label: 'Song Grid', icon: Table2 },
  { id: 'snapshots', label: 'Snapshots', icon: Camera },
  { id: 'notifications', label: 'Notifications', icon: Bell },
];

function initialTabFromPath(): TabId {
  const path = window.location.pathname.replace(/^\/+/, '');
  if (NAV_ITEMS.some((n) => n.id === path)) {
    return path as TabId;
  }
  return 'dashboard';
}

export function App() {
  const { t } = useI18n();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [tab, setTab] = useState<TabId>(initialTabFromPath);
  const [sseConnected, setSseConnected] = useState(false);
  const [sseVersion, setSseVersion] = useState(0);
  const [songGridFilter, setSongGridFilter] = useState<{ status?: string; ruleId?: string } | null>(
    null
  );
  const [reviewBanner, setReviewBanner] = useState<{
    ruleId: string;
    ruleName: string;
    reviewCount: number;
  } | null>(null);

  const checkAuth = useCallback(async () => {
    const status = await api<AuthStatus>('/api/auth/status');
    setAuth(status);
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const es = new EventSource('/api/events', { withCredentials: true });
    es.addEventListener('connected', () => setSseConnected(true));
    const bump = () => setSseVersion((v) => v + 1);
    es.addEventListener('sync_started', bump);
    es.addEventListener('sync_completed', (evt) => {
      bump();
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          data?: { ruleId?: string; ruleName?: string; reviewCount?: number };
        };
        const reviewCount = Number(parsed.data?.reviewCount ?? 0);
        if (reviewCount > 0 && parsed.data?.ruleId) {
          setReviewBanner({
            ruleId: parsed.data.ruleId,
            ruleName: parsed.data.ruleName ?? 'Sync rule',
            reviewCount,
          });
        }
      } catch {
        // Ignore malformed SSE payload
      }
    });
    es.addEventListener('sync_failed', bump);
    es.addEventListener('plugin_toggled', bump);
    es.addEventListener('rate_limited', bump);
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [auth?.authenticated]);

  const navigate = (next: string) => {
    const valid = NAV_ITEMS.find((n) => n.id === next)?.id ?? 'dashboard';
    setTab(valid);
    const nextUrl = valid === 'dashboard' ? '/' : `/${valid}`;
    window.history.pushState({}, '', nextUrl);
  };

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    await checkAuth();
  };

  if (!auth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-950 text-xs text-zinc-400">
        {t('Connecting to MSync...')}
      </div>
    );
  }

  if (!auth.authenticated) {
    return <AuthPage initialized={auth.initialized} onAuthenticated={() => void checkAuth()} />;
  }

  return (
    <div className="min-h-screen flex bg-zinc-950 text-zinc-100">
      {/* Sidebar */}
      <aside className="w-60 shrink-0 border-r border-zinc-800/80 bg-zinc-950 flex flex-col justify-between p-4">
        <div className="space-y-6">
          <div className="flex items-center gap-2.5 px-2">
            <div className="h-9 w-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Disc3 className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-white tracking-tight">MSync</div>
              <div className="text-[11px] text-zinc-500">{t('Music Sync Server')}</div>
            </div>
          </div>

          <nav className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => navigate(item.id)}
                  className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 border border-transparent'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {t(item.label)}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-3 pt-4 border-t border-zinc-800/80">
          <div className="px-2">
            <LanguageSwitcher />
          </div>
          <div className="flex items-center justify-between px-2 text-[11px] text-zinc-400">
            <span className="flex items-center gap-1.5">
              <span
                className={`h-2 w-2 rounded-full ${
                  sseConnected ? 'bg-emerald-400' : 'bg-zinc-600'
                }`}
              />
              {sseConnected ? t('Live Stream') : t('Connecting...')}
            </span>
            <span className="text-zinc-500">{auth.username}</span>
          </div>
          <button
            onClick={() => void logout()}
            className="w-full flex items-center gap-2 rounded-lg px-3 py-2 text-xs text-zinc-400 hover:bg-zinc-900 hover:text-rose-300 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            {t('Sign Out')}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 p-6 lg:p-8 overflow-y-auto">
        {reviewBanner && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
            <span>
              {t('Matching finished for {name}: {count} track(s) could not be auto-synced and need your decision.', {
                name: reviewBanner.ruleName,
                count: reviewBanner.reviewCount,
              })}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  setSongGridFilter({ status: 'review', ruleId: reviewBanner.ruleId });
                  setReviewBanner(null);
                  navigate('songs');
                }}
                className="rounded-lg bg-amber-400 hover:bg-amber-300 px-3 py-1 font-semibold text-zinc-950 cursor-pointer"
              >
                {t('Review {count} Track(s)', { count: reviewBanner.reviewCount })}
              </button>
              <button
                onClick={() => setReviewBanner(null)}
                className="text-amber-300/80 hover:text-white cursor-pointer"
              >
                {t('Dismiss')}
              </button>
            </div>
          </div>
        )}
        {tab === 'dashboard' && <DashboardPage onNavigate={navigate} sseVersion={sseVersion} />}
        {tab === 'plugins' && <PluginsPage />}
        {tab === 'accounts' && <AccountsPage />}
        {tab === 'sync' && (
          <SyncRulesPage
            sseVersion={sseVersion}
            onOpenReview={(ruleId) => {
              setSongGridFilter({ status: 'review', ruleId });
              setReviewBanner(null);
              navigate('songs');
            }}
          />
        )}
        {tab === 'songs' && <SongGridPage sseVersion={sseVersion} initialFilter={songGridFilter} />}
        {tab === 'snapshots' && <SnapshotsPage />}
        {tab === 'notifications' && <NotificationsPage />}
      </main>
    </div>
  );
}
