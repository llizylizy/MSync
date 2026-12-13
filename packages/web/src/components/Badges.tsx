import type { PlatformId } from '@msync/shared';
import { useI18n } from '../lib/i18n';

const PLATFORM_STYLES: Record<PlatformId, { label: string; cls: string }> = {
  netease: {
    label: 'Netease',
    cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  },
  spotify: {
    label: 'Spotify',
    cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  },
  'youtube-music': {
    label: 'YouTube Music',
    cls: 'bg-red-500/15 text-red-300 border-red-500/30',
  },
  'qq-music': {
    label: 'QQ Music',
    cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  },
};

export function PlatformBadge({ platform }: { platform: PlatformId }) {
  const { t } = useI18n();
  const style = PLATFORM_STYLES[platform] ?? {
    label: platform,
    cls: 'bg-zinc-800 text-zinc-300 border-zinc-700',
  };
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-md border ${style.cls}`}
    >
      {t(style.label)}
    </span>
  );
}

const STATUS_STYLES: Record<string, string> = {
  synced: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  completed: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  connected: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  uncertain: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  partial: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  pending: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  running: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  unmatched: 'bg-zinc-700/40 text-zinc-300 border-zinc-600',
  skipped: 'bg-zinc-800 text-zinc-400 border-zinc-700',
  failed: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  expired: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  error: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

export function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n();
  const cls = STATUS_STYLES[status] ?? 'bg-zinc-800 text-zinc-300 border-zinc-700';
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full border capitalize ${cls}`}
    >
      {t(status)}
    </span>
  );
}
