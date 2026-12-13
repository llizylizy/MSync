import { useCallback, useEffect, useState } from 'react';
import { Camera, Download, Eye, RotateCcw } from 'lucide-react';
import { PlatformBadge } from '../components/Badges';
import { api, formatDuration, formatRelativeTime, type SnapshotView } from '../lib/api';
import { useI18n } from '../lib/i18n';

export function SnapshotsPage() {
  const { t } = useI18n();
  const [snapshots, setSnapshots] = useState<SnapshotView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<SnapshotView | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ snapshots: SnapshotView[] }>('/api/snapshots');
      setSnapshots(res.snapshots);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const inspect = async (id: string) => {
    try {
      const res = await api<{ snapshot: SnapshotView }>(`/api/snapshots/${id}`);
      setInspecting(res.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const restore = async (snap: SnapshotView) => {
    const ok = window.confirm(
      t(
        'Restore "{name}" ({count} tracks) to this snapshot? MSync will automatically save a pre-restore snapshot first.',
        { name: snap.targetName, count: snap.trackCount }
      )
    );
    if (!ok) return;

    setRestoringId(snap.id);
    setError(null);
    try {
      const res = await api<{
        preRestoreSnapshotId: string;
        addedCount: number;
        removedCount: number;
      }>(`/api/snapshots/${snap.id}/restore`, { method: 'POST' });
      setNotice(
        t('Restored "{name}" (+{added} added, -{removed} removed). Safety pre-restore snapshot: {id}', {
          name: snap.targetName,
          added: res.addedCount,
          removed: res.removedCount,
          id: res.preRestoreSnapshotId.slice(0, 8),
        })
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t('Pre-Amendment Data Snapshots')}</h2>
        <p className="text-xs text-zinc-400">
          {t('Every mutation creates a verified SHA-256 snapshot beforehand. Inspect, export, or restore any point-in-time library state.')}
        </p>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-sm text-zinc-400">{t('Loading snapshots...')}</div>
      ) : snapshots.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-10 text-center text-xs text-zinc-400">
          <Camera className="h-6 w-6 mx-auto mb-2 text-zinc-500" />
          {t('No snapshots recorded yet. A snapshot is created automatically whenever a sync modifies a playlist or Liked Songs.')}
        </div>
      ) : (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800 text-zinc-400">
                <th className="p-3 font-medium">{t('Captured At')}</th>
                <th className="p-3 font-medium">{t('Platform')}</th>
                <th className="p-3 font-medium">{t('Target')}</th>
                <th className="p-3 font-medium">{t('Reason')}</th>
                <th className="p-3 font-medium">{t('Tracks')}</th>
                <th className="p-3 font-medium">{t('Checksum')}</th>
                <th className="p-3 font-medium text-right">{t('Actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {snapshots.map((snap) => (
                <tr key={snap.id} className="hover:bg-zinc-800/30">
                  <td className="p-3 text-zinc-300">
                    {formatRelativeTime(snap.createdAt, t('Never'))}
                  </td>
                  <td className="p-3">
                    <PlatformBadge platform={snap.platform} />
                  </td>
                  <td className="p-3 font-medium text-white">{snap.targetName}</td>
                  <td className="p-3 font-mono text-zinc-400">{snap.reason}</td>
                  <td className="p-3 font-mono text-zinc-200">{snap.trackCount}</td>
                  <td className="p-3 font-mono text-zinc-500">{snap.checksum.slice(0, 12)}</td>
                  <td className="p-3 text-right">
                    <div className="inline-flex items-center gap-2">
                      <button
                        onClick={() => void inspect(snap.id)}
                        className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-2.5 py-1 text-zinc-200 cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        {t('Inspect')}
                      </button>
                      <a
                        href={`/api/snapshots/${snap.id}/export`}
                        className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-2.5 py-1 text-zinc-200"
                      >
                        <Download className="h-3.5 w-3.5" />
                        JSON
                      </a>
                      <button
                        onClick={() => void restore(snap)}
                        disabled={restoringId === snap.id}
                        className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 px-2.5 py-1 text-amber-200 disabled:opacity-40 cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        {restoringId === snap.id ? t('Restoring...') : t('Restore')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {inspecting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-white">
                  {t('Snapshot: {name}', { name: inspecting.targetName })}
                </h3>
                <p className="text-xs text-zinc-400">
                  {t('{count} tracks · SHA-256 {hash}', {
                    count: inspecting.trackCount,
                    hash: inspecting.checksum.slice(0, 16),
                  })}
                </p>
              </div>
              <button
                onClick={() => setInspecting(null)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-zinc-800/60 rounded-xl border border-zinc-800 bg-zinc-950">
              {(inspecting.tracks ?? []).map((t, idx) => (
                <div key={`${t.externalId}-${idx}`} className="flex items-center justify-between px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium text-zinc-100 truncate">{t.title}</div>
                    <div className="text-[11px] text-zinc-400 truncate">
                      {t.artists.join(', ')} · {t.album}
                    </div>
                  </div>
                  <div className="shrink-0 font-mono text-zinc-400 ml-3">
                    {formatDuration(t.durationMs)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
