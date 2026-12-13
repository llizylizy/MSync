import { useCallback, useEffect, useState } from 'react';
import { Copy, Check, Power, Settings2, ShieldAlert, Sliders } from 'lucide-react';
import { PlatformBadge } from '../components/Badges';
import { api, type PluginView } from '../lib/api';
import { useI18n } from '../lib/i18n';

export function PluginsPage() {
  const { t } = useI18n();
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<PluginView | null>(null);
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [rateDraft, setRateDraft] = useState({
    requestsPerMinute: 30,
    maxConcurrency: 2,
    minDelayMs: 350,
    jitterMs: 200,
    maxSearchesPerRun: 0,
  });
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<{ plugins: PluginView[] }>('/api/plugins');
      setPlugins(res.plugins);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const togglePlugin = async (plugin: PluginView) => {
    if (!plugin.manifest.ready) return;
    setBusyId(plugin.id);
    setError(null);
    try {
      const action = plugin.enabled ? 'disable' : 'enable';
      await api(`/api/plugins/${plugin.id}/${action}`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const openSettings = (plugin: PluginView) => {
    setEditing(plugin);
    const draft: Record<string, string> = {};
    for (const f of plugin.manifest.configSchema) {
      draft[f.key] = String(plugin.config[f.key] ?? '');
    }
    setConfigDraft(draft);
    setRateDraft({
      ...plugin.rateLimit,
      maxSearchesPerRun: plugin.rateLimit.maxSearchesPerRun ?? 0,
    });
  };

  const saveSettings = async () => {
    if (!editing) return;
    setBusyId(editing.id);
    try {
      await api(`/api/plugins/${editing.id}/settings`, {
        method: 'PUT',
        body: JSON.stringify({
          config: configDraft,
          rateLimit: rateDraft,
        }),
      });
      setEditing(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const clearCooldown = async (plugin: PluginView) => {
    setBusyId(plugin.id);
    setError(null);
    try {
      await api(`/api/plugins/${plugin.id}/clear-cooldown`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const defaultRedirectOrigin =
    window.location.protocol === 'http:' && window.location.hostname === 'localhost'
      ? `http://127.0.0.1${window.location.port ? `:${window.location.port}` : ''}`
      : window.location.origin;
  const defaultRedirectUri = `${defaultRedirectOrigin}/api/plugins/spotify/oauth/callback`;
  const effectiveRedirectUri = (configDraft.redirectUri ?? '').trim() || defaultRedirectUri;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t('Music Platform Plugins')}</h2>
        <p className="text-xs text-zinc-400">
          {t('All platform integrations operate as isolated plugins and stay dormant until you explicitly enable them.')}
        </p>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-sm text-zinc-400">{t('Loading plugins...')}</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {plugins.map((p) => {
            const ready = p.manifest.ready;
            return (
              <div
                key={p.id}
                className={`rounded-2xl border p-5 transition ${
                  p.enabled
                    ? 'border-emerald-500/40 bg-zinc-900/80'
                    : 'border-zinc-800 bg-zinc-900/50'
                }`}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2.5">
                      <PlatformBadge platform={p.id} />
                      <span className="text-sm font-semibold text-white">{p.manifest.name}</span>
                      <span className="text-[11px] text-zinc-500">v{p.manifest.version}</span>
                      {!ready && (
                        <span className="rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400 border border-zinc-700">
                          {t('Coming Soon')}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-400 leading-relaxed">{p.manifest.description}</p>
                  </div>

                  <button
                    onClick={() => void togglePlugin(p)}
                    disabled={!ready || busyId === p.id}
                    className={`shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      p.enabled
                        ? 'bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
                        : 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700 border border-zinc-700'
                    }`}
                  >
                    <Power className="h-3.5 w-3.5" />
                    {busyId === p.id ? t('Working...') : p.enabled ? t('Enabled') : t('Enable')}
                  </button>
                </div>

                <div className="mt-4 pt-4 border-t border-zinc-800/80 flex items-center justify-between gap-2 text-xs">
                  <div className="text-zinc-400 flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span>
                      {t('Safe Speed:')}{' '}
                      <span className="text-zinc-200 font-mono">
                        {t('{rpm} rpm', { rpm: p.rateLimit.requestsPerMinute })}
                      </span>{' '}
                      ·{' '}
                      <span className="text-zinc-200 font-mono">
                        {t('{ms}ms delay', { ms: p.rateLimit.minDelayMs })}
                      </span>
                      {(p.rateLimit.maxSearchesPerRun ?? 0) > 0 && (
                        <>
                          {' '}
                          ·{' '}
                          <span className="text-zinc-200 font-mono">
                            {t('{n} searches/run', { n: p.rateLimit.maxSearchesPerRun ?? 0 })}
                          </span>
                        </>
                      )}
                    </span>
                    {p.rateLimiterStats?.pausedUntil && (
                      <>
                        <span className="rounded bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.5 text-[10px] text-amber-300 font-mono">
                          {t('Cooldown until {time}', {
                            time: new Date(p.rateLimiterStats.pausedUntil).toLocaleTimeString(),
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={() => void clearCooldown(p)}
                          disabled={busyId === p.id}
                          className="rounded border border-zinc-700 bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-200 hover:bg-zinc-700 cursor-pointer disabled:opacity-40"
                        >
                          {t('Clear Cooldown')}
                        </button>
                      </>
                    )}
                  </div>

                  {ready && (
                    <button
                      onClick={() => openSettings(p)}
                      className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-white cursor-pointer"
                    >
                      <Settings2 className="h-3.5 w-3.5" />
                      {t('Configure')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Plugin Configuration Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PlatformBadge platform={editing.id} />
                <h3 className="text-base font-semibold text-white">
                  {t('{name} Settings', { name: editing.manifest.name })}
                </h3>
              </div>
              <button
                onClick={() => setEditing(null)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>

            {editing.id === 'spotify' && (
              <div className="rounded-lg border border-sky-500/20 bg-sky-500/10 p-3 text-xs text-sky-200 space-y-1.5">
                <div className="font-medium">{t('Spotify Redirect URI')}</div>
                <div className="flex items-center justify-between gap-2 bg-zinc-950/70 rounded px-2.5 py-1.5 font-mono text-[11px] text-zinc-200">
                  <span className="truncate">{effectiveRedirectUri}</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(effectiveRedirectUri);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                    className="shrink-0 text-sky-300 hover:text-white cursor-pointer"
                  >
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
                <p className="text-[11px] text-sky-300/80">
                  {t('Spotify requires 127.0.0.1 instead of localhost for local HTTP redirect URIs.')}
                </p>
              </div>
            )}

            {editing.manifest.configSchema.length > 0 && (
              <div className="space-y-3">
                {editing.manifest.configSchema.map((field) => {
                  const secretConfigured = Boolean(editing.config[`${field.key}Configured`]);
                  return (
                    <div key={field.key}>
                      <label className="block text-xs font-medium text-zinc-300 mb-1">
                        {field.label}
                        {secretConfigured && (
                          <span className="ml-2 text-[11px] text-emerald-400">{t('(Saved)')}</span>
                        )}
                      </label>
                      <input
                        type={
                          field.type === 'password'
                            ? 'password'
                            : field.type === 'number'
                              ? 'number'
                              : 'text'
                        }
                        min={field.type === 'number' ? 1 : undefined}
                        value={configDraft[field.key] ?? ''}
                        placeholder={
                          secretConfigured
                            ? t('Leave blank to keep saved secret')
                            : field.placeholder
                        }
                        onChange={(e) =>
                          setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                        className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                      />
                      {field.description && (
                        <p className="mt-1 text-[11px] text-zinc-500">{field.description}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="pt-3 border-t border-zinc-800 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                <Sliders className="h-3.5 w-3.5 text-emerald-400" />
                {t('API Policy & Rate Limit Pacing')}
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-zinc-400 mb-1">{t('Requests / min')}</label>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={rateDraft.requestsPerMinute}
                    onChange={(e) =>
                      setRateDraft((r) => ({ ...r, requestsPerMinute: Number(e.target.value) }))
                    }
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-zinc-400 mb-1">{t('Max Concurrency')}</label>
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={rateDraft.maxConcurrency}
                    onChange={(e) =>
                      setRateDraft((r) => ({ ...r, maxConcurrency: Number(e.target.value) }))
                    }
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-zinc-400 mb-1">{t('Min Delay (ms)')}</label>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    step={50}
                    value={rateDraft.minDelayMs}
                    onChange={(e) =>
                      setRateDraft((r) => ({ ...r, minDelayMs: Number(e.target.value) }))
                    }
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-zinc-400 mb-1">{t('Random Jitter (ms)')}</label>
                  <input
                    type="number"
                    min={0}
                    max={5000}
                    step={50}
                    value={rateDraft.jitterMs}
                    onChange={(e) =>
                      setRateDraft((r) => ({ ...r, jitterMs: Number(e.target.value) }))
                    }
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-white"
                  />
                </div>
                <div className="col-span-2">
                  <label className="block text-zinc-400 mb-1">
                    {t('Max Searches / Run (0 = unlimited)')}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={5000}
                    step={10}
                    value={rateDraft.maxSearchesPerRun}
                    onChange={(e) =>
                      setRateDraft((r) => ({ ...r, maxSearchesPerRun: Number(e.target.value) }))
                    }
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-white"
                  />
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-lg bg-zinc-950/70 p-2.5 text-[11px] text-zinc-400">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-400" />
                <span>
                  {t('Keeping Netease / QQ Music ≤ 20 req/min and Spotify ≤ 12 req/min with a per-run search budget protects large libraries from 429 quota lockouts.')}
                </span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setEditing(null)}
                className="rounded-lg border border-zinc-700 px-3.5 py-2 text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
              >
                {t('Cancel')}
              </button>
              <button
                onClick={() => void saveSettings()}
                disabled={busyId === editing.id}
                className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
              >
                {t('Save Settings')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
