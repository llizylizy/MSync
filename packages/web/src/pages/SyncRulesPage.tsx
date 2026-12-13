import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Clock,
  FlaskConical,
  Play,
  Plus,
  ScrollText,
  Settings,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { PlatformBadge, StatusBadge } from '../components/Badges';
import type { NotificationEventType } from '@msync/shared';
import {
  api,
  formatRelativeTime,
  type AccountView,
  type AiConfigView,
  type MatchAttribute,
  type Playlist,
  type SyncRuleView,
  type SyncRunView,
} from '../lib/api';
import { useI18n } from '../lib/i18n';

const RULE_NOTIFY_OPTIONS: Array<{ id: NotificationEventType; label: string }> = [
  { id: 'sync_completed', label: 'Matching / sync finished' },
  { id: 'uncertain_matches', label: 'Tracks unable to sync (with AI suggestions)' },
  { id: 'sync_failed', label: 'Sync errors / failures' },
];

const MATCH_ATTR_OPTIONS: Array<{ id: MatchAttribute; label: string }> = [
  { id: 'title', label: 'Song Title' },
  { id: 'artist', label: 'Artist' },
  { id: 'album', label: 'Album' },
  { id: 'releaseDate', label: 'Release Date (if available)' },
];

export function SyncRulesPage({
  sseVersion,
  onOpenReview,
}: {
  sseVersion: number;
  onOpenReview?: (ruleId: string) => void;
}) {
  const { t } = useI18n();
  const [rules, setRules] = useState<SyncRuleView[]>([]);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [runs, setRuns] = useState<SyncRunView[]>([]);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [inspectRun, setInspectRun] = useState<SyncRunView | null>(null);

  // Create / Edit modal state
  const [showModal, setShowModal] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [srcAccountId, setSrcAccountId] = useState('');
  const [srcPlaylists, setSrcPlaylists] = useState<Playlist[]>([]);
  const [srcTargetId, setSrcTargetId] = useState('');
  const [dstAccountId, setDstAccountId] = useState('');
  const [dstPlaylists, setDstPlaylists] = useState<Playlist[]>([]);
  const [dstTargetId, setDstTargetId] = useState('');
  const [direction, setDirection] = useState<'one_way' | 'two_way'>('one_way');
  const [syncExisting, setSyncExisting] = useState(true);
  const [scheduleMode, setScheduleMode] = useState<'manual' | 'timer' | 'auto'>('manual');
  const [cronExpression, setCronExpression] = useState('0 */6 * * *');
  const [autoPollMinutes, setAutoPollMinutes] = useState(15);
  const [allowDeletions, setAllowDeletions] = useState(false);
  const [maxDeleteRatio, setMaxDeleteRatio] = useState(0.2);
  const [notifyEvents, setNotifyEvents] = useState<NotificationEventType[]>([
    'sync_completed',
    'uncertain_matches',
    'sync_failed',
  ]);
  const [matchAttributes, setMatchAttributes] = useState<MatchAttribute[]>([
    'title',
    'artist',
    'album',
  ]);
  const [aiMatchEnabled, setAiMatchEnabled] = useState(false);

  const load = useCallback(async () => {
    try {
      const [rulesRes, acctsRes, runsRes, aiRes] = await Promise.all([
        api<{ rules: SyncRuleView[] }>('/api/sync-rules'),
        api<{ accounts: AccountView[] }>('/api/accounts'),
        api<{ runs: SyncRunView[] }>('/api/sync-runs?limit=20'),
        api<{ ai: AiConfigView }>('/api/settings/ai').catch(() => ({
          ai: { baseUrl: '', model: '', hasApiKey: false, apiKeyMasked: '', configured: false },
        })),
      ]);
      setRules(rulesRes.rules);
      setAccounts(acctsRes.accounts);
      setRuns(runsRes.runs);
      setAiConfigured(aiRes.ai.configured);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, sseVersion]);

  const loadPlaylistsFor = async (accountId: string, side: 'src' | 'dst', preferredTargetId?: string) => {
    if (!accountId) return;
    try {
      const res = await api<{ playlists: Playlist[] }>(`/api/accounts/${accountId}/playlists`);
      const nextTarget =
        preferredTargetId && res.playlists.some((p) => p.externalId === preferredTargetId)
          ? preferredTargetId
          : (res.playlists[0]?.externalId ?? '');
      if (side === 'src') {
        setSrcPlaylists(res.playlists);
        setSrcTargetId(nextTarget);
      } else {
        setDstPlaylists(res.playlists);
        setDstTargetId(nextTarget);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openCreateModal = () => {
    setEditingRuleId(null);
    setName('');
    setDirection('one_way');
    setSyncExisting(true);
    setScheduleMode('manual');
    setCronExpression('0 */6 * * *');
    setAutoPollMinutes(15);
    setAllowDeletions(false);
    setMaxDeleteRatio(0.2);
    setNotifyEvents(['sync_completed', 'uncertain_matches', 'sync_failed']);
    setMatchAttributes(['title', 'artist', 'album']);
    setAiMatchEnabled(false);
    setError(null);
    setShowModal(true);
    if (accounts[0]) {
      setSrcAccountId(accounts[0].id);
      void loadPlaylistsFor(accounts[0].id, 'src');
    }
    const second = accounts[1] ?? accounts[0];
    if (second) {
      setDstAccountId(second.id);
      void loadPlaylistsFor(second.id, 'dst');
    }
  };

  const openEditModal = (rule: SyncRuleView) => {
    setEditingRuleId(rule.id);
    setName(rule.name);
    setSrcAccountId(rule.sourceAccountId);
    setSrcTargetId(rule.sourceTargetId);
    setDstAccountId(rule.destAccountId);
    setDstTargetId(rule.destTargetId);
    setDirection(rule.direction);
    setSyncExisting(rule.syncExisting);
    setScheduleMode(rule.scheduleMode);
    setCronExpression(rule.cronExpression ?? '0 */6 * * *');
    setAutoPollMinutes(rule.autoPollMinutes);
    setAllowDeletions(rule.allowDeletions);
    setMaxDeleteRatio(rule.maxDeleteRatio);
    setNotifyEvents(rule.notifyEvents);
    setMatchAttributes(rule.matchAttributes);
    setAiMatchEnabled(rule.aiMatchEnabled);
    setError(null);
    setShowModal(true);
    void loadPlaylistsFor(rule.sourceAccountId, 'src', rule.sourceTargetId);
    void loadPlaylistsFor(rule.destAccountId, 'dst', rule.destTargetId);
  };

  const saveRule = async () => {
    const editingRule = editingRuleId ? rules.find((r) => r.id === editingRuleId) : null;
    const srcPl = srcPlaylists.find((p) => p.externalId === srcTargetId);
    const dstPl = dstPlaylists.find((p) => p.externalId === dstTargetId);
    const resolvedSrcTargetId = srcPl?.externalId ?? (editingRule ? editingRule.sourceTargetId : '');
    const resolvedDstTargetId = dstPl?.externalId ?? (editingRule ? editingRule.destTargetId : '');
    if (!name.trim() || !resolvedSrcTargetId || !resolvedDstTargetId) {
      setError(t('Please provide a rule name and select both source & destination playlists'));
      return;
    }

    setError(null);
    try {
      const payload = {
        name: name.trim(),
        sourceAccountId: srcAccountId,
        sourceTargetType: srcPl
          ? srcPl.isLikedPlaylist
            ? 'liked'
            : 'playlist'
          : editingRule!.sourceTargetType,
        sourceTargetId: resolvedSrcTargetId,
        sourceTargetName: srcPl?.name ?? editingRule!.sourceTargetName,
        destAccountId: dstAccountId,
        destTargetType: dstPl
          ? dstPl.isLikedPlaylist
            ? 'liked'
            : 'playlist'
          : editingRule!.destTargetType,
        destTargetId: resolvedDstTargetId,
        destTargetName: dstPl?.name ?? editingRule!.destTargetName,
        direction,
        scheduleMode,
        cronExpression: scheduleMode === 'timer' ? cronExpression : null,
        autoPollMinutes,
        allowDeletions: direction === 'one_way' ? allowDeletions : false,
        maxDeleteRatio,
        syncExisting,
        notifyEvents,
        matchAttributes,
        aiMatchEnabled,
      };
      await api(editingRuleId ? `/api/sync-rules/${editingRuleId}` : '/api/sync-rules', {
        method: editingRuleId ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      });
      setShowModal(false);
      setEditingRuleId(null);
      setName('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleNotifyEvent = (evt: NotificationEventType) => {
    setNotifyEvents((prev) => (prev.includes(evt) ? prev.filter((e) => e !== evt) : [...prev, evt]));
  };

  const toggleMatchAttr = (attr: MatchAttribute) => {
    setMatchAttributes((prev) => {
      if (prev.includes(attr)) {
        return prev.length > 1 ? prev.filter((a) => a !== attr) : prev;
      }
      return [...prev, attr];
    });
  };

  const runRule = async (ruleId: string, dryRun: boolean) => {
    setRunningId(ruleId);
    setError(null);
    try {
      const res = await api<{ run: SyncRunView }>(`/api/sync-rules/${ruleId}/run`, {
        method: 'POST',
        body: JSON.stringify({ dryRun }),
      });
      setInspectRun(res.run);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningId(null);
    }
  };

  const toggleEnabled = async (rule: SyncRuleView) => {
    await api(`/api/sync-rules/${rule.id}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled: !rule.enabled }),
    });
    await load();
  };

  const deleteRule = async (id: string) => {
    if (!window.confirm(t('Delete this sync rule and its song grid rows?'))) return;
    await api(`/api/sync-rules/${id}`, { method: 'DELETE' });
    await load();
  };

  const acctMap = new Map(accounts.map((a) => [a.id, a]));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">{t('Sync Rules & Schedules')}</h2>
          <p className="text-xs text-zinc-400">
            {t('Configure Manual, Timer (Cron), or Auto-Watch syncs. Every write is protected by a pre-sync snapshot and add-only default.')}
          </p>
        </div>

        <button
          onClick={openCreateModal}
          disabled={accounts.length === 0}
          className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 px-3.5 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          {t('New Sync Rule')}
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-sm text-zinc-400">{t('Loading sync rules...')}</div>
      ) : rules.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-10 text-center text-xs text-zinc-400">
          {t('No sync rules configured yet. Connect your accounts and click "New Sync Rule".')}
        </div>
      ) : (
        <div className="space-y-4">
          {rules.map((rule) => {
            const srcAcct = acctMap.get(rule.sourceAccountId);
            const dstAcct = acctMap.get(rule.destAccountId);
            const isBusy = runningId === rule.id || rule.running;

            return (
              <div
                key={rule.id}
                className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2.5">
                      <span className="text-sm font-semibold text-white">{rule.name}</span>
                      {rule.lastStatus && <StatusBadge status={rule.lastStatus} />}
                      <span className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 capitalize">
                        <Clock className="h-3 w-3" />
                        {rule.scheduleMode}
                        {rule.scheduleMode === 'timer' && rule.cronExpression
                          ? ` (${rule.cronExpression})`
                          : ''}
                        {rule.scheduleMode === 'auto' ? ` (${rule.autoPollMinutes}m)` : ''}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
                        <ShieldCheck className="h-3 w-3 text-emerald-400" />
                        {rule.allowDeletions
                          ? t('Mirror (max {pct}% del)', { pct: Math.round(rule.maxDeleteRatio * 100) })
                          : t('Add-Only Safe')}
                      </span>
                      {!rule.syncExisting && (
                        <span className="rounded-md bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-[11px] text-sky-300">
                          {t('New Tracks Only')}
                        </span>
                      )}
                      {rule.aiMatchEnabled && (
                        <span className="rounded-md bg-violet-500/15 border border-violet-500/30 px-2 py-0.5 text-[11px] text-violet-300">
                          {t('AI Match')}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
                      {srcAcct && <PlatformBadge platform={srcAcct.pluginId} />}
                      <span>
                        {srcAcct?.label ?? 'Unknown'}: <strong>{rule.sourceTargetName}</strong>
                      </span>
                      {rule.direction === 'two_way' ? (
                        <ArrowLeftRight className="h-3.5 w-3.5 text-sky-400" />
                      ) : (
                        <ArrowRight className="h-3.5 w-3.5 text-emerald-400" />
                      )}
                      {dstAcct && <PlatformBadge platform={dstAcct.pluginId} />}
                      <span>
                        {dstAcct?.label ?? 'Unknown'}: <strong>{rule.destTargetName}</strong>
                      </span>
                    </div>

                    <div className="text-[11px] text-zinc-500">
                      {t('Last run: {time}', { time: formatRelativeTime(rule.lastRunAt, t('Never')) })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void toggleEnabled(rule)}
                      className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                        rule.enabled
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                          : 'border-zinc-700 bg-zinc-950 text-zinc-400'
                      }`}
                    >
                      {rule.enabled ? t('Active') : t('Paused')}
                    </button>
                    <button
                      onClick={() => void runRule(rule.id, true)}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 disabled:opacity-40 cursor-pointer"
                    >
                      <FlaskConical className="h-3.5 w-3.5" />
                      {t('Dry Run')}
                    </button>
                    <button
                      onClick={() => void runRule(rule.id, false)}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 disabled:opacity-40 cursor-pointer"
                    >
                      <Play className="h-3.5 w-3.5" />
                      {isBusy ? t('Syncing...') : t('Sync Now')}
                    </button>
                    <button
                      onClick={() => openEditModal(rule)}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 cursor-pointer"
                      title={t('Configure rule')}
                    >
                      <Settings className="h-3.5 w-3.5" />
                      {t('Configure')}
                    </button>
                    <button
                      onClick={() => void deleteRule(rule.id)}
                      className="p-1.5 text-zinc-500 hover:text-rose-400 cursor-pointer"
                      title={t('Delete rule')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Recent Runs History */}
      {runs.length > 0 && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
          <h3 className="text-sm font-semibold text-white mb-3">{t('Execution History')}</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-400">
                  <th className="py-2 pr-3">{t('Time')}</th>
                  <th className="py-2 pr-3">{t('Trigger')}</th>
                  <th className="py-2 pr-3">{t('Status')}</th>
                  <th className="py-2 pr-3">{t('Scanned')}</th>
                  <th className="py-2 pr-3">{t('Added')}</th>
                  <th className="py-2 pr-3">{t('Uncertain')}</th>
                  <th className="py-2 pr-3">{t('Logs')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 pr-3 text-zinc-300">
                      {formatRelativeTime(r.startedAt, t('Never'))}
                    </td>
                    <td className="py-2 pr-3 capitalize">
                      {r.trigger}
                      {r.dryRun ? ' (dry)' : ''}
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge status={r.status} />
                    </td>
                    <td className="py-2 pr-3 font-mono">{r.totalScanned}</td>
                    <td className="py-2 pr-3 font-mono text-emerald-400">+{r.addedCount}</td>
                    <td className="py-2 pr-3 font-mono text-amber-400">{r.uncertainCount}</td>
                    <td className="py-2 pr-3">
                      <button
                        onClick={() => setInspectRun(r)}
                        className="inline-flex items-center gap-1 text-sky-400 hover:underline cursor-pointer"
                      >
                        <ScrollText className="h-3.5 w-3.5" />
                        {t('View')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create / Edit Rule Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {editingRuleId ? t('Configure Sync Rule') : t('Create Sync Rule')}
              </h3>
              <button
                onClick={() => setShowModal(false)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1">
                {t('Rule Name')}
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('e.g. Netease Liked -> Spotify Liked')}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white"
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2.5">
                <div className="text-xs font-semibold text-zinc-200">{t('Source')}</div>
                <select
                  value={srcAccountId}
                  onChange={(e) => {
                    setSrcAccountId(e.target.value);
                    void loadPlaylistsFor(e.target.value, 'src');
                  }}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.pluginId}] {a.label} ({a.displayName})
                    </option>
                  ))}
                </select>
                <select
                  value={srcTargetId}
                  onChange={(e) => setSrcTargetId(e.target.value)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                >
                  {srcPlaylists.map((pl) => (
                    <option key={pl.externalId} value={pl.externalId}>
                      {pl.isLikedPlaylist ? '♥ ' : ''}
                      {pl.name} ({pl.trackCount})
                    </option>
                  ))}
                </select>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2.5">
                <div className="text-xs font-semibold text-zinc-200">{t('Destination')}</div>
                <select
                  value={dstAccountId}
                  onChange={(e) => {
                    setDstAccountId(e.target.value);
                    void loadPlaylistsFor(e.target.value, 'dst');
                  }}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.pluginId}] {a.label} ({a.displayName})
                    </option>
                  ))}
                </select>
                <select
                  value={dstTargetId}
                  onChange={(e) => setDstTargetId(e.target.value)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                >
                  {dstPlaylists.map((pl) => (
                    <option key={pl.externalId} value={pl.externalId}>
                      {pl.isLikedPlaylist ? '♥ ' : ''}
                      {pl.name} ({pl.trackCount})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-4 text-xs">
              {/* a. Sync direction */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <label className="block text-zinc-200 font-medium">
                  {t('1. Sync direction (one-way or multi-way)')}
                </label>
                <select
                  value={direction}
                  onChange={(e) => setDirection(e.target.value as 'one_way' | 'two_way')}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-white"
                >
                  <option value="one_way">{t('One-way (Source → Destination only)')}</option>
                  <option value="two_way">
                    {t('Two-way / Multi-way (Tracks added to either list sync to the other)')}
                  </option>
                </select>
              </div>

              {/* b. Existing tracks */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <div className="text-zinc-200 font-medium">
                  {t('2. Sync existing tracks in the playlist?')}
                </div>
                <div className="flex flex-wrap gap-4 text-zinc-300">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="syncExisting"
                      checked={syncExisting}
                      onChange={() => setSyncExisting(true)}
                    />
                    {t('Yes, sync existing tracks now')}
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="syncExisting"
                      checked={!syncExisting}
                      onChange={() => setSyncExisting(false)}
                    />
                    {t('No, only sync newly added tracks going forward')}
                  </label>
                </div>
              </div>

              {/* c. Allow track removals */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <div className="text-zinc-200 font-medium">
                  {t('3. Allow removing tracks from the destination playlist?')}
                </div>
                <label className="flex items-center gap-2 cursor-pointer text-zinc-300">
                  <input
                    type="checkbox"
                    checked={direction === 'one_way' && allowDeletions}
                    disabled={direction === 'two_way'}
                    onChange={(e) => setAllowDeletions(e.target.checked)}
                    className="rounded border-zinc-700"
                  />
                  <span>
                    {direction === 'two_way'
                      ? t('Disabled in Two-way mode (add-only to protect both playlists)')
                      : t('Yes, remove destination tracks missing from source (One-Way Mirror)')}
                  </span>
                </label>
                {direction === 'one_way' && allowDeletions && (
                  <div className="flex items-center gap-2 pl-6">
                    <span className="text-zinc-400">{t('Max Delete Ratio Guard:')}</span>
                    <input
                      type="number"
                      min={0.05}
                      max={1}
                      step={0.05}
                      value={maxDeleteRatio}
                      onChange={(e) => setMaxDeleteRatio(Number(e.target.value))}
                      className="w-20 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-white"
                    />
                  </div>
                )}
              </div>

              {/* d. Sync interval / schedule */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <label className="block text-zinc-200 font-medium">
                  {t('4. Sync interval / schedule')}
                </label>
                <select
                  value={scheduleMode}
                  onChange={(e) => setScheduleMode(e.target.value as 'manual' | 'timer' | 'auto')}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-white"
                >
                  <option value="manual">{t('Manual only')}</option>
                  <option value="timer">{t('Timer (Cron schedule)')}</option>
                  <option value="auto">{t('Auto-check interval (fingerprint watch)')}</option>
                </select>
                {scheduleMode === 'timer' && (
                  <input
                    type="text"
                    value={cronExpression}
                    onChange={(e) => setCronExpression(e.target.value)}
                    placeholder="0 */6 * * *"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-white"
                  />
                )}
                {scheduleMode === 'auto' && (
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-400">{t('Check every (minutes):')}</span>
                    <input
                      type="number"
                      min={5}
                      max={1440}
                      value={autoPollMinutes}
                      onChange={(e) => setAutoPollMinutes(Number(e.target.value))}
                      className="w-24 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-white"
                    />
                  </div>
                )}
              </div>

              {/* e. Notification settings */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <div className="text-zinc-200 font-medium">{t('5. Notification settings')}</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-zinc-300">
                  {RULE_NOTIFY_OPTIONS.map((opt) => (
                    <label key={opt.id} className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={notifyEvents.includes(opt.id)}
                        onChange={() => toggleNotifyEvent(opt.id)}
                      />
                      {t(opt.label)}
                    </label>
                  ))}
                </div>
              </div>

              {/* f. Matching attributes */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
                <div className="text-zinc-200 font-medium">
                  {t('6. Matching attributes (plus track duration)')}
                </div>
                <div className="grid grid-cols-2 gap-2 text-zinc-300">
                  {MATCH_ATTR_OPTIONS.map((opt) => (
                    <label key={opt.id} className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={matchAttributes.includes(opt.id)}
                        onChange={() => toggleMatchAttr(opt.id)}
                      />
                      {t(opt.label)}
                    </label>
                  ))}
                </div>
              </div>

              {/* g. AI-assisted matching */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-1.5">
                <div className="text-zinc-200 font-medium">{t('7. AI-assisted matching')}</div>
                <label className="flex items-center gap-2 cursor-pointer text-zinc-300">
                  <input
                    type="checkbox"
                    checked={aiMatchEnabled}
                    onChange={(e) => setAiMatchEnabled(e.target.checked)}
                  />
                  <span>
                    {t('Use cloud LLM to match or suggest decisions for uncertain/unmatched tracks')}
                  </span>
                </label>
                {aiMatchEnabled && !aiConfigured && (
                  <p className="text-[11px] text-amber-300 pl-6">
                    {t('Cloud AI endpoint is not configured yet — set it under Notifications → Cloud AI Matcher before running.')}
                  </p>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowModal(false)}
                className="rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-300 cursor-pointer"
              >
                {t('Cancel')}
              </button>
              <button
                onClick={() => void saveRule()}
                className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
              >
                {editingRuleId ? t('Save Changes') : t('Save Rule')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Run Logs Modal */}
      {inspectRun && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h3 className="text-base font-semibold text-white">{t('Sync Run Report')}</h3>
                <StatusBadge status={inspectRun.status} />
              </div>
              <button
                onClick={() => setInspectRun(null)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>
            <div className="grid grid-cols-4 gap-2 text-xs">
              <div className="rounded bg-zinc-950 p-2.5">
                <div className="text-zinc-500">{t('Scanned')}</div>
                <div className="font-mono text-white">{inspectRun.totalScanned}</div>
              </div>
              <div className="rounded bg-zinc-950 p-2.5">
                <div className="text-zinc-500">{t('Added')}</div>
                <div className="font-mono text-emerald-400">+{inspectRun.addedCount}</div>
              </div>
              <div className="rounded bg-zinc-950 p-2.5">
                <div className="text-zinc-500">{t('Uncertain')}</div>
                <div className="font-mono text-amber-400">{inspectRun.uncertainCount}</div>
              </div>
              <div className="rounded bg-zinc-950 p-2.5">
                <div className="text-zinc-500">{t('Snapshots')}</div>
                <div className="font-mono text-violet-300">{inspectRun.snapshotIds.length}</div>
              </div>
            </div>
            {onOpenReview && inspectRun.uncertainCount + inspectRun.unmatchedCount > 0 && (
              <div className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
                <span>
                  {t('{count} track(s) could not sync automatically.', {
                    count: inspectRun.uncertainCount + inspectRun.unmatchedCount,
                  })}
                </span>
                <button
                  onClick={() => {
                    const ruleId = inspectRun.ruleId;
                    setInspectRun(null);
                    onOpenReview(ruleId);
                  }}
                  className="rounded-lg bg-amber-400 hover:bg-amber-300 px-3 py-1 font-semibold text-zinc-950 cursor-pointer"
                >
                  {t('Review Now')}
                </button>
              </div>
            )}
            <pre className="flex-1 overflow-y-auto rounded-xl bg-zinc-950 p-3 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap">
              {inspectRun.logs.join('\n') || t('No log lines recorded.')}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
