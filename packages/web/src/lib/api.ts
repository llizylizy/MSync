import type {
  AiMatchSuggestion,
  MatchAttribute,
  MatchCandidate,
  NotificationEventType,
  PlatformId,
  Playlist,
  PluginManifest,
  RateLimitConfig,
  RateLimiterStats,
  SnapshotReason,
  SyncDirection,
  SyncScheduleMode,
  SyncTargetType,
  Track,
} from '@msync/shared';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg =
      (data as { error?: string; message?: string })?.error ??
      (data as { message?: string })?.message ??
      `HTTP ${res.status}`;
    throw new ApiError(res.status, errMsg);
  }

  return data as T;
}

export function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

export function formatRelativeTime(iso: string | null | undefined, neverLabel = 'Never'): string {
  if (!iso) return neverLabel;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(document.documentElement.lang || undefined);
}

export interface AuthStatus {
  initialized: boolean;
  authenticated: boolean;
  username: string | null;
}

export interface PluginView {
  id: PlatformId;
  manifest: PluginManifest;
  enabled: boolean;
  rateLimit: RateLimitConfig;
  rateLimiterStats: RateLimiterStats | null;
  config: Record<string, unknown>;
  updatedAt: string;
}

export interface AccountView {
  id: string;
  pluginId: PlatformId;
  label: string;
  externalUserId: string;
  displayName: string;
  avatarUrl: string | null;
  authType: string;
  status: 'connected' | 'expired' | 'error';
  lastError: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncRuleView {
  id: string;
  name: string;
  enabled: boolean;
  running?: boolean;
  sourceAccountId: string;
  sourceTargetType: SyncTargetType;
  sourceTargetId: string;
  sourceTargetName: string;
  destAccountId: string;
  destTargetType: SyncTargetType;
  destTargetId: string;
  destTargetName: string;
  direction: SyncDirection;
  scheduleMode: SyncScheduleMode;
  cronExpression: string | null;
  autoPollMinutes: number;
  allowDeletions: boolean;
  maxDeleteRatio: number;
  syncExisting: boolean;
  notifyEvents: NotificationEventType[];
  matchAttributes: MatchAttribute[];
  aiMatchEnabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
}

export interface SyncRunView {
  id: string;
  ruleId: string;
  trigger: 'manual' | 'timer' | 'auto';
  dryRun: boolean;
  status: 'running' | 'completed' | 'partial' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  totalScanned: number;
  addedCount: number;
  removedCount: number;
  uncertainCount: number;
  unmatchedCount: number;
  failedCount: number;
  snapshotIds: string[];
  errorMessage: string | null;
  logs: string[];
}

export interface SongItemView {
  id: string;
  ruleId: string;
  directionLeg: string;
  sourceAccountId: string;
  sourcePlatform: PlatformId;
  sourceTrackId: string;
  sourceTitle: string;
  sourceArtists: string;
  sourceAlbum: string;
  sourceDurationMs: number;
  sourceIsrc: string | null;
  destAccountId: string;
  destPlatform: PlatformId;
  destTrackId: string | null;
  destTitle: string | null;
  destArtists: string | null;
  destAlbum: string | null;
  destDurationMs: number | null;
  status: 'synced' | 'pending' | 'uncertain' | 'unmatched' | 'failed' | 'skipped';
  confidenceScore: number | null;
  matchReason: string | null;
  candidates: MatchCandidate[];
  aiSuggestion?: AiMatchSuggestion | null;
  lastRunId: string | null;
  updatedAt: string;
}

export interface SnapshotView {
  id: string;
  accountId: string;
  platform: PlatformId;
  targetType: SyncTargetType;
  targetId: string;
  targetName: string;
  syncRunId: string | null;
  reason: SnapshotReason;
  trackCount: number;
  checksum: string;
  createdAt: string;
  tracks?: Track[];
}

export interface NotificationChannelView {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  events: NotificationEventType[];
  config: {
    chatId?: string;
    hasBotToken?: boolean;
    botTokenMasked?: string;
  };
  updatedAt: string;
}

export interface DashboardData {
  kpis: {
    enabledPlugins: number;
    totalPlugins: number;
    connectedAccounts: number;
    totalAccounts: number;
    activeRules: number;
    totalRules: number;
    totalSongs: number;
    syncedSongs: number;
    uncertainSongs: number;
    unmatchedSongs: number;
    totalSnapshots: number;
  };
  songStats: Record<string, number>;
  plugins: Array<{ id: PlatformId; name: string; ready: boolean; enabled: boolean }>;
  rateLimiters: RateLimiterStats[];
  recentRuns: SyncRunView[];
  upcomingRuns: Array<{ ruleId: string; ruleName: string; mode: string; nextRunAt: string | null }>;
}

export interface AiConfigView {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configured: boolean;
}

export type { Playlist, Track, MatchCandidate, PlatformId, MatchAttribute, AiMatchSuggestion };
