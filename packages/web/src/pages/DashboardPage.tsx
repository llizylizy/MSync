import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  CheckCircle2,
  Gauge,
  Plug,
  RefreshCw,
  Users,
} from 'lucide-react';
import { PlatformBadge, StatusBadge } from '../components/Badges';
import { api, formatRelativeTime, type DashboardData } from '../lib/api';
import { useI18n } from '../lib/i18n';

interface DashboardPageProps {
  onNavigate: (tab: string) => void;
  sseVersion: number;
}

export function DashboardPage({ onNavigate, sseVersion }: DashboardPageProps) {
  const { t } = useI18n();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<DashboardData>('/api/dashboard');
      setData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, sseVersion]);

  if (loading && !data) {
    return <div className="text-sm text-zinc-400">{t('Loading dashboard telemetry...')}</div>;
  }

  if (error && !data) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-300">
        {error}
      </div>
    );
  }

  if (!data) return null;

  const kpis = [
    {
      label: t('Enabled Plugins'),
      value: `${data.kpis.enabledPlugins} / ${data.kpis.totalPlugins}`,
      icon: Plug,
      accent: 'text-sky-400',
      action: () => onNavigate('plugins'),
    },
    {
      label: t('Connected Accounts'),
      value: `${data.kpis.connectedAccounts} / ${data.kpis.totalAccounts}`,
      icon: Users,
      accent: 'text-emerald-400',
      action: () => onNavigate('accounts'),
    },
    {
      label: t('Synced Songs'),
      value: String(data.kpis.syncedSongs),
      icon: CheckCircle2,
      accent: 'text-emerald-400',
      action: () => onNavigate('songs'),
    },
    {
      label: t('Uncertain Matches'),
      value: String(data.kpis.uncertainSongs),
      icon: AlertTriangle,
      accent: data.kpis.uncertainSongs > 0 ? 'text-amber-400' : 'text-zinc-400',
      action: () => onNavigate('songs'),
    },
    {
      label: t('Safety Snapshots'),
      value: String(data.kpis.totalSnapshots),
      icon: Camera,
      accent: 'text-violet-400',
      action: () => onNavigate('snapshots'),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">{t('System Overview')}</h2>
          <p className="text-xs text-zinc-400">
            {t('Plugin state, API speed guards, sync health, and snapshot protection')}
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('Refresh')}
        </button>
      </div>

      {/* KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        {kpis.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.label}
              onClick={item.action}
              className="text-left rounded-xl border border-zinc-800 bg-zinc-900/60 hover:border-zinc-700 p-4 transition cursor-pointer"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-zinc-400">{item.label}</span>
                <Icon className={`h-4 w-4 ${item.accent}`} />
              </div>
              <div className="text-2xl font-semibold text-white">{item.value}</div>
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Safe API Rate Limiters */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 text-emerald-400" />
              <h3 className="text-sm font-semibold text-white">
                {t('API Speed & Rate-Limit Guards')}
              </h3>
            </div>
            <span className="text-xs text-zinc-500">{t('Per-plugin throttlers')}</span>
          </div>

          {data.rateLimiters.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-400">
              {t('No plugins are currently enabled. Enable Netease or Spotify in')}{' '}
              <button
                onClick={() => onNavigate('plugins')}
                className="text-emerald-400 underline cursor-pointer"
              >
                {t('Plugins')}
              </button>{' '}
              {t('to activate safe API pacing.')}
            </div>
          ) : (
            <div className="space-y-3">
              {data.rateLimiters.map((rl) => (
                <div
                  key={rl.pluginId}
                  className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3.5"
                >
                  <div className="flex items-center justify-between mb-2">
                    <PlatformBadge platform={rl.pluginId} />
                    <span className="text-xs text-zinc-400">
                      {t('{rpm} req/min · max {conc} concurrent · {delay}ms+{jitter}ms gap', {
                        rpm: rl.requestsPerMinute,
                        conc: rl.maxConcurrency,
                        delay: rl.minDelayMs,
                        jitter: rl.jitterMs,
                      })}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-xs">
                    <div>
                      <div className="text-zinc-500">{t('Tokens')}</div>
                      <div className="font-mono text-zinc-200">{rl.availableTokens}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">{t('Queue')}</div>
                      <div className="font-mono text-zinc-200">{rl.queueDepth}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">{t('Total Calls')}</div>
                      <div className="font-mono text-zinc-200">{rl.totalRequests}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">{t('429 Hits')}</div>
                      <div
                        className={`font-mono ${
                          rl.rateLimitedCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                        }`}
                      >
                        {rl.rateLimitedCount}
                      </div>
                    </div>
                  </div>
                  {rl.pausedUntil && (
                    <div className="mt-2 text-xs text-amber-300">
                      {t('Cooldown active until {time}', {
                        time: formatRelativeTime(rl.pausedUntil, t('Never')),
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Upcoming Scheduled Runs */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-semibold text-white">
                {t('Upcoming Timer & Auto Syncs')}
              </h3>
            </div>
            <button
              onClick={() => onNavigate('sync')}
              className="text-xs text-emerald-400 hover:underline cursor-pointer"
            >
              {t('Manage Rules')}
            </button>
          </div>

          {data.upcomingRuns.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-400">
              {t('No scheduled timer or auto-watch rules active yet.')}
            </div>
          ) : (
            <div className="space-y-2">
              {data.upcomingRuns.map((u) => (
                <div
                  key={u.ruleId}
                  className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5 text-xs"
                >
                  <div>
                    <div className="font-medium text-zinc-100">{u.ruleName}</div>
                    <div className="text-zinc-500 capitalize">
                      {t('Mode: {mode}', { mode: u.mode })}
                    </div>
                  </div>
                  <div className="text-right text-zinc-300 font-mono">
                    {u.nextRunAt ? formatRelativeTime(u.nextRunAt, t('Never')) : '—'}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Recent Sync Runs */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-semibold text-white">{t('Recent Sync Runs')}</h3>
          <button
            onClick={() => onNavigate('songs')}
            className="text-xs text-emerald-400 hover:underline cursor-pointer"
          >
            {t('Inspect Song Grid →')}
          </button>
        </div>

        {data.recentRuns.length === 0 ? (
          <div className="text-xs text-zinc-400 py-6 text-center">
            {t('No sync runs recorded yet. Create a rule in Sync Rules to start.')}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-400">
                  <th className="py-2 pr-4 font-medium">{t('Started')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Trigger')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Status')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Scanned')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Added')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Uncertain')}</th>
                  <th className="py-2 pr-4 font-medium">{t('Snapshots')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {data.recentRuns.map((run) => (
                  <tr key={run.id} className="hover:bg-zinc-800/30">
                    <td className="py-2.5 pr-4 text-zinc-300">
                      {formatRelativeTime(run.startedAt, t('Never'))}
                    </td>
                    <td className="py-2.5 pr-4 capitalize text-zinc-300">
                      {run.trigger}
                      {run.dryRun ? ' (dry)' : ''}
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusBadge status={run.status} />
                    </td>
                    <td className="py-2.5 pr-4 font-mono">{run.totalScanned}</td>
                    <td className="py-2.5 pr-4 font-mono text-emerald-400">+{run.addedCount}</td>
                    <td className="py-2.5 pr-4 font-mono text-amber-400">{run.uncertainCount}</td>
                    <td className="py-2.5 pr-4 font-mono text-violet-300">
                      {run.snapshotIds.length}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
