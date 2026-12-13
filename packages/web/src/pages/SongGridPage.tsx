import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  Clock,
  Loader2,
  RefreshCw,
  Search,
  SkipForward,
  X,
} from 'lucide-react';
import { PlatformBadge, StatusBadge } from '../components/Badges';
import {
  api,
  formatDuration,
  type MatchCandidate,
  type SongItemView,
  type SyncRuleView,
  type Track,
} from '../lib/api';
import { quickDecisionQueue } from '../lib/decisionQueue';
import { useI18n } from '../lib/i18n';

const columnHelper = createColumnHelper<SongItemView>();

const STATUS_TABS = [
  { id: 'all', label: 'All' },
  { id: 'review', label: 'Needs Review' },
  { id: 'synced', label: 'Synced' },
  { id: 'uncertain', label: 'Uncertain' },
  { id: 'unmatched', label: 'Unmatched' },
  { id: 'pending', label: 'Pending' },
  { id: 'failed', label: 'Failed' },
  { id: 'skipped', label: 'Skipped' },
] as const;

export function SongGridPage({
  sseVersion,
  initialFilter,
}: {
  sseVersion: number;
  initialFilter?: { status?: string; ruleId?: string } | null;
}) {
  const { t } = useI18n();
  const [items, setItems] = useState<SongItemView[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [rules, setRules] = useState<SyncRuleView[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>(initialFilter?.status ?? 'all');
  const [ruleFilter, setRuleFilter] = useState<string>(initialFilter?.ruleId ?? 'all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sorting, setSorting] = useState<SortingState>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Match Review Drawer state
  const [selectedItem, setSelectedItem] = useState<SongItemView | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const queueState = useSyncExternalStore(
    quickDecisionQueue.subscribe,
    quickDecisionQueue.getSnapshot
  );

  const tableContainerRef = useRef<HTMLDivElement>(null);

  const loadSongs = useCallback(async () => {
    try {
      const params = new URLSearchParams({
        status: statusFilter,
        ruleId: ruleFilter,
        platform: platformFilter,
        limit: '1500',
      });
      if (searchQuery.trim()) {
        params.set('q', searchQuery.trim());
      }
      const [songsRes, rulesRes] = await Promise.all([
        api<{ items: SongItemView[]; counts: Record<string, number> }>(`/api/songs?${params.toString()}`),
        api<{ rules: SyncRuleView[] }>('/api/sync-rules'),
      ]);
      setItems(songsRes.items);
      setCounts(songsRes.counts);
      setRules(rulesRes.rules);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, ruleFilter, platformFilter, searchQuery]);

  useEffect(() => {
    if (initialFilter?.status) setStatusFilter(initialFilter.status);
    if (initialFilter?.ruleId) setRuleFilter(initialFilter.ruleId);
  }, [initialFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadSongs();
    }, 120);
    return () => clearTimeout(timer);
  }, [loadSongs, sseVersion]);

  useEffect(() => {
    const unsubComplete = quickDecisionQueue.onComplete((evt) => {
      if (!evt.ok) {
        setError(evt.error ?? 'Action failed');
        return;
      }

      const nextStatus = evt.status ?? (evt.action === 'match' ? 'synced' : 'skipped');
      const applyUpdate = (item: SongItemView): SongItemView => ({
        ...item,
        status: nextStatus,
        ...(evt.action === 'match' && evt.destTrack
          ? {
              destTrackId: evt.destTrack.externalId,
              destTitle: evt.destTrack.title,
              destArtists: evt.destTrack.artists.join(', '),
              destAlbum: evt.destTrack.album,
              destDurationMs: evt.destTrack.durationMs,
              confidenceScore: 1,
            }
          : {}),
      });

      setItems((prev) => prev.map((item) => (item.id === evt.itemId ? applyUpdate(item) : item)));
      setSelectedItem((prev) => (prev && prev.id === evt.itemId ? applyUpdate(prev) : prev));

      if (evt.previousStatus !== nextStatus) {
        setCounts((prev) => {
          const next = { ...prev };
          next[evt.previousStatus] = Math.max(0, (next[evt.previousStatus] ?? 0) - 1);
          next[nextStatus] = (next[nextStatus] ?? 0) + 1;
          const wasReview =
            evt.previousStatus === 'uncertain' || evt.previousStatus === 'unmatched';
          const isReview = nextStatus === 'uncertain' || nextStatus === 'unmatched';
          if (wasReview && !isReview) {
            next.review = Math.max(0, (next.review ?? 0) - 1);
          } else if (!wasReview && isReview) {
            next.review = (next.review ?? 0) + 1;
          }
          return next;
        });
      }
    });

    const unsubDrain = quickDecisionQueue.onDrain(() => {
      void loadSongs();
    });

    return () => {
      unsubComplete();
      unsubDrain();
    };
  }, [loadSongs]);

  const approveTrack = useCallback((item: SongItemView, track: Track) => {
    setError(null);
    quickDecisionQueue.clearError();
    quickDecisionQueue.enqueue({
      itemId: item.id,
      action: 'match',
      previousStatus: item.status,
      destTrack: track,
      sourceTitle: item.sourceTitle,
    });
    setSelectedItem((curr) => (curr?.id === item.id ? null : curr));
  }, []);

  const approveCandidate = (item: SongItemView, candidate: MatchCandidate) => {
    approveTrack(item, candidate.track);
  };

  const skipItem = useCallback((item: SongItemView) => {
    setError(null);
    quickDecisionQueue.clearError();
    quickDecisionQueue.enqueue({
      itemId: item.id,
      action: 'skip',
      previousStatus: item.status,
      sourceTitle: item.sourceTitle,
    });
    setSelectedItem((curr) => (curr?.id === item.id ? null : curr));
  }, []);

  const columns = useMemo(
    () => [
      columnHelper.accessor('sourceTitle', {
        header: t('Source Track'),
        cell: (info) => {
          const row = info.row.original;
          return (
            <div className="min-w-0">
              <div className="font-medium text-zinc-100 truncate">{row.sourceTitle}</div>
              <div className="text-[11px] text-zinc-400 truncate">
                {row.sourceArtists} · {row.sourceAlbum || 'Single'}
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor('sourcePlatform', {
        header: t('Route'),
        cell: (info) => {
          const row = info.row.original;
          return (
            <div className="flex items-center gap-1.5">
              <PlatformBadge platform={row.sourcePlatform} />
              <span className="text-zinc-500">→</span>
              <PlatformBadge platform={row.destPlatform} />
            </div>
          );
        },
      }),
      columnHelper.accessor('sourceDurationMs', {
        header: t('Duration'),
        cell: (info) => {
          const row = info.row.original;
          const diff =
            row.destDurationMs !== null
              ? ((row.destDurationMs - row.sourceDurationMs) / 1000).toFixed(1)
              : null;
          return (
            <div className="font-mono text-xs text-zinc-300">
              {formatDuration(row.sourceDurationMs)}
              {diff !== null && (
                <div className="text-[10px] text-zinc-500">
                  {Number(diff) >= 0 ? `+${diff}s` : `${diff}s`}
                </div>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor('destTitle', {
        header: t('Matched Destination'),
        cell: (info) => {
          const row = info.row.original;
          if (!row.destTitle) {
            return <span className="text-xs text-zinc-500 italic">{t('No target matched')}</span>;
          }
          return (
            <div className="min-w-0">
              <div className="text-zinc-200 truncate">{row.destTitle}</div>
              <div className="text-[11px] text-zinc-400 truncate">{row.destArtists}</div>
            </div>
          );
        },
      }),
      columnHelper.accessor('confidenceScore', {
        header: t('Score'),
        cell: (info) => {
          const val = info.getValue();
          if (val === null || val === undefined) return <span className="text-zinc-500">—</span>;
          const pct = Math.round(val * 100);
          const cls =
            pct >= 88 ? 'text-emerald-400' : pct >= 60 ? 'text-amber-400' : 'text-zinc-400';
          return <span className={`font-mono font-semibold ${cls}`}>{pct}%</span>;
        },
      }),
      columnHelper.accessor('status', {
        header: t('Status'),
        cell: (info) => <StatusBadge status={info.getValue()} />,
      }),
      columnHelper.display({
        id: 'quickDecision',
        header: t('AI / Quick Decision'),
        cell: (info) => {
          const row = info.row.original;
          const ai = row.aiSuggestion;
          const suggested = ai?.suggestedTrack ?? row.candidates[0]?.track ?? null;
          const queued = queueState.byItemId[row.id];
          const needsDecision = row.status === 'uncertain' || row.status === 'unmatched';
          if (!ai && !needsDecision && !queued) {
            return <span className="text-zinc-600">—</span>;
          }
          const isRowQueued = Boolean(queued);
          const isMatchWaiting = queued?.action === 'match';
          const isSkipWaiting = queued?.action === 'skip';
          return (
            <div className="space-y-1">
              {ai && (
                <div
                  className={`text-[11px] truncate ${
                    ai.decision === 'skip'
                      ? 'text-zinc-400'
                      : ai.decision === 'match'
                        ? 'text-emerald-300'
                        : 'text-violet-300'
                  }`}
                  title={ai.reason}
                >
                  {ai.decision === 'skip'
                    ? t('AI: Skip')
                    : t('AI: Match → {title}', {
                        title: ai.suggestedTrack?.title ?? t('review'),
                      })}
                </div>
              )}
              {(needsDecision || isRowQueued) && (
                <div className="flex items-center gap-1.5">
                  {suggested && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        approveTrack(row, suggested);
                      }}
                      disabled={isRowQueued}
                      title={
                        isMatchWaiting
                          ? queued.state === 'running'
                            ? t('Processing...')
                            : t('Queued...')
                          : undefined
                      }
                      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${
                        isMatchWaiting
                          ? 'bg-emerald-500/25 border-emerald-500/50 text-emerald-200 cursor-wait opacity-90'
                          : isRowQueued
                            ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 disabled:opacity-35 disabled:cursor-not-allowed'
                            : 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-500/40 text-emerald-300 cursor-pointer'
                      }`}
                    >
                      {isMatchWaiting ? (
                        queued.state === 'running' ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Clock className="h-3 w-3" />
                        )
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      {t('Match')}
                    </button>
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      skipItem(row);
                    }}
                    disabled={isRowQueued}
                    title={
                      isSkipWaiting
                        ? queued.state === 'running'
                          ? t('Processing...')
                          : t('Queued...')
                        : undefined
                    }
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] ${
                      isSkipWaiting
                        ? 'bg-zinc-700/80 border-zinc-500 text-zinc-100 cursor-wait opacity-90'
                        : isRowQueued
                          ? 'bg-zinc-800 border-zinc-700 text-zinc-300 disabled:opacity-35 disabled:cursor-not-allowed'
                          : 'bg-zinc-800 hover:bg-zinc-700 border-zinc-700 text-zinc-300 cursor-pointer'
                    }`}
                  >
                    {isSkipWaiting ? (
                      queued.state === 'running' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Clock className="h-3 w-3" />
                      )
                    ) : (
                      <SkipForward className="h-3 w-3" />
                    )}
                    {t('Skip')}
                  </button>
                </div>
              )}
            </div>
          );
        },
      }),
    ],
    [approveTrack, queueState.byItemId, skipItem, t]
  );

  const table = useReactTable({
    data: items,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const { rows } = table.getRowModel();

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => tableContainerRef.current,
    estimateSize: () => 56,
    overscan: 12,
  });

  const retryItem = async (item: SongItemView) => {
    setRetryingId(item.id);
    setError(null);
    try {
      await api(`/api/songs/${item.id}/retry`, { method: 'POST' });
      await loadSongs();
      setSelectedItem(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingId(null);
    }
  };

  const selectedQueued = selectedItem ? queueState.byItemId[selectedItem.id] : undefined;
  const isSelectedRetrying = Boolean(selectedItem && retryingId === selectedItem.id);
  const isSelectedBusy = Boolean(selectedQueued) || isSelectedRetrying;

  return (
    <div className="space-y-4 h-full flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">{t('Song Status Grid')}</h2>
          <p className="text-xs text-zinc-400">
            {t('Virtualized song ledger. Uncertain matches are held back automatically — click any row to inspect scores or approve.')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {queueState.pendingCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('Queue: {count} pending', { count: queueState.pendingCount })}
            </span>
          )}
          <button
            onClick={() => void loadSongs()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('Refresh')}
          </button>
        </div>
      </div>

      {/* Status Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab.id;
          const count = counts[tab.id] ?? 0;
          return (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium border transition cursor-pointer ${
                active
                  ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <span>{t(tab.label)}</span>
              <span className="font-mono text-[11px] opacity-80">{count}</span>
            </button>
          );
        })}
      </div>

      {/* Search & Dropdown Filters */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className="md:col-span-2 relative">
          <Search className="h-3.5 w-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('Filter by song title, artist, or album...')}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 pl-8 pr-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
          />
        </div>
        <select
          value={ruleFilter}
          onChange={(e) => setRuleFilter(e.target.value)}
          className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200"
        >
          <option value="all">{t('All Sync Rules')}</option>
          {rules.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value)}
          className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200"
        >
          <option value="all">{t('All Platforms')}</option>
          <option value="netease">{t('Netease Cloud Music')}</option>
          <option value="qq-music">{t('QQ Music')}</option>
          <option value="spotify">Spotify</option>
        </select>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* Virtualized Data Grid */}
      <div
        ref={tableContainerRef}
        className="flex-1 min-h-[420px] max-h-[68vh] overflow-auto rounded-xl border border-zinc-800 bg-zinc-900/60"
      >
        {loading ? (
          <div className="p-8 text-center text-xs text-zinc-400">{t('Loading song grid...')}</div>
        ) : rows.length === 0 ? (
          <div className="p-10 text-center text-xs text-zinc-400">
            {t('No songs match the current filters. Run a Sync Rule to populate the grid.')}
          </div>
        ) : (
          <table className="w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-zinc-950 border-b border-zinc-800">
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id}>
                  {hg.headers.map((header) => (
                    <th
                      key={header.id}
                      onClick={header.column.getToggleSortingHandler()}
                      className="px-3 py-2.5 font-medium text-zinc-400 cursor-pointer select-none hover:text-white"
                    >
                      <div className="inline-flex items-center gap-1">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        <ArrowUpDown className="h-3 w-3 opacity-40" />
                      </div>
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {rowVirtualizer.getVirtualItems().length > 0 && (
                <tr style={{ height: `${rowVirtualizer.getVirtualItems()[0]!.start}px` }}>
                  <td colSpan={columns.length} />
                </tr>
              )}
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const row = rows[vRow.index]!;
                const isSelected = selectedItem?.id === row.original.id;
                return (
                  <tr
                    key={row.id}
                    onClick={() => setSelectedItem(row.original)}
                    style={{ height: `${vRow.size}px` }}
                    className={`border-b border-zinc-800/50 cursor-pointer transition ${
                      isSelected ? 'bg-emerald-500/10' : 'hover:bg-zinc-800/40'
                    }`}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <td key={cell.id} className="px-3 py-2 max-w-[240px]">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                );
              })}
              {rowVirtualizer.getVirtualItems().length > 0 && (
                <tr
                  style={{
                    height: `${
                      rowVirtualizer.getTotalSize() -
                      rowVirtualizer.getVirtualItems()[rowVirtualizer.getVirtualItems().length - 1]!
                        .end
                    }px`,
                  }}
                >
                  <td colSpan={columns.length} />
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Match Review Drawer */}
      {selectedItem && (
        <div className="fixed inset-y-0 right-0 z-50 w-full max-w-lg border-l border-zinc-800 bg-zinc-950 p-6 shadow-2xl overflow-y-auto space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <StatusBadge status={selectedItem.status} />
                <PlatformBadge platform={selectedItem.sourcePlatform} />
                <span className="text-zinc-500 text-xs">→</span>
                <PlatformBadge platform={selectedItem.destPlatform} />
              </div>
              <h3 className="text-base font-semibold text-white">{selectedItem.sourceTitle}</h3>
              <p className="text-xs text-zinc-400">
                {selectedItem.sourceArtists} · {selectedItem.sourceAlbum} ·{' '}
                {formatDuration(selectedItem.sourceDurationMs)}
              </p>
            </div>
            <button
              onClick={() => setSelectedItem(null)}
              className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {selectedItem.aiSuggestion && (
            <div className="rounded-xl border border-violet-500/30 bg-violet-500/10 p-3 text-xs text-violet-200 space-y-1">
              <div className="font-semibold">
                {t('AI Suggestion:')}{' '}
                {selectedItem.aiSuggestion.decision === 'skip'
                  ? t('Skip')
                  : t('Match → {title}', {
                      title: selectedItem.aiSuggestion.suggestedTrack?.title ?? t('review'),
                    })}
              </div>
              <div className="text-violet-300/90">{selectedItem.aiSuggestion.reason}</div>
            </div>
          )}

          {selectedItem.matchReason && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-xs text-zinc-300">
              {selectedItem.matchReason}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              onClick={() => void retryItem(selectedItem)}
              disabled={isSelectedBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 px-3 py-1.5 text-xs text-zinc-200 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isSelectedRetrying ? 'animate-spin' : ''}`} />
              {t('Re-search Candidates')}
            </button>
            <button
              onClick={() => skipItem(selectedItem)}
              disabled={isSelectedBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 px-3 py-1.5 text-xs text-zinc-300 cursor-pointer"
            >
              {selectedQueued?.action === 'skip' ? (
                selectedQueued.state === 'running' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Clock className="h-3.5 w-3.5" />
                )
              ) : (
                <SkipForward className="h-3.5 w-3.5" />
              )}
              {t('Skip Track')}
            </button>
          </div>

          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              {t('Candidate Matches ({count})', { count: selectedItem.candidates.length })}
            </h4>

            {selectedItem.candidates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-500">
                {t('No destination candidates cached for this track yet.')}
              </div>
            ) : (
              selectedItem.candidates.map((cand) => (
                <div
                  key={cand.track.externalId}
                  className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-white truncate">
                          {cand.track.title}
                        </span>
                        {selectedItem.aiSuggestion?.suggestedTrack?.externalId ===
                          cand.track.externalId && (
                          <span className="shrink-0 rounded bg-violet-500/20 border border-violet-500/40 px-1.5 py-0.5 text-[10px] text-violet-200">
                            {t('AI Suggested')}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-400 truncate">
                        {cand.track.artists.join(', ')} · {cand.track.album} ·{' '}
                        {formatDuration(cand.track.durationMs)}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-sm font-semibold text-emerald-400">
                      {Math.round(cand.score.composite * 100)}%
                    </span>
                  </div>

                  <div className="grid grid-cols-4 gap-2 text-[11px] text-zinc-400">
                    <div>{t('Title: {pct}%', { pct: Math.round(cand.score.titleScore * 100) })}</div>
                    <div>{t('Artist: {pct}%', { pct: Math.round(cand.score.artistScore * 100) })}</div>
                    <div>{t('Album: {pct}%', { pct: Math.round(cand.score.albumScore * 100) })}</div>
                    <div>{t('Diff: {sec}s', { sec: (cand.score.durationDiffMs / 1000).toFixed(1) })}</div>
                  </div>

                  {cand.score.versionConflict && (
                    <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      {t('Version mismatch detected (e.g. Live / Remix / Instrumental)')}
                    </div>
                  )}

                  <button
                    onClick={() => approveCandidate(selectedItem, cand)}
                    disabled={isSelectedBusy}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 px-3 py-1.5 text-xs font-semibold text-zinc-950 cursor-pointer"
                  >
                    {selectedQueued?.action === 'match' ? (
                      selectedQueued.state === 'running' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Clock className="h-3.5 w-3.5" />
                      )
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    {t('Approve & Sync (with Pre-Snapshot)')}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
