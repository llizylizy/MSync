export type PlatformId = 'netease' | 'spotify' | 'youtube-music' | 'qq-music';

export interface Track {
  externalId: string;
  platform: PlatformId;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc?: string;
  coverUrl?: string;
  externalUrl?: string;
  position?: number;
  releaseDate?: string;
}

export interface Playlist {
  externalId: string;
  platform: PlatformId;
  name: string;
  description?: string;
  trackCount: number;
  isLikedPlaylist: boolean;
  coverUrl?: string;
  fingerprint?: string;
}

export type MatchStatus = 'confident' | 'uncertain' | 'unmatched';

export type SongSyncStatus =
  | 'synced'
  | 'pending'
  | 'uncertain'
  | 'unmatched'
  | 'failed'
  | 'skipped';

export type MatchAttribute = 'title' | 'artist' | 'album' | 'releaseDate';

export interface MatchScoreBreakdown {
  composite: number;
  titleScore: number;
  artistScore: number;
  albumScore: number;
  durationScore: number;
  releaseDateScore?: number;
  durationDiffMs: number;
  isrcMatch: boolean;
  versionConflict: boolean;
  reason: string;
}

export interface MatchCandidate {
  track: Track;
  score: MatchScoreBreakdown;
}

export interface AiMatchSuggestion {
  decision: 'match' | 'uncertain' | 'skip';
  suggestedTrack?: Track;
  reason: string;
  model?: string;
}

export interface MatchResult {
  status: MatchStatus;
  bestMatch?: MatchCandidate;
  candidates: MatchCandidate[];
  reason: string;
}

export interface RateLimitConfig {
  requestsPerMinute: number;
  maxConcurrency: number;
  minDelayMs: number;
  jitterMs: number;
  maxSearchesPerRun?: number;
}

export interface RateLimiterStats {
  pluginId: PlatformId;
  requestsPerMinute: number;
  maxConcurrency: number;
  minDelayMs: number;
  jitterMs: number;
  queueDepth: number;
  activeRequests: number;
  availableTokens: number;
  totalRequests: number;
  rateLimitedCount: number;
  pausedUntil: string | null;
}

export type SyncDirection = 'one_way' | 'two_way';
export type SyncScheduleMode = 'manual' | 'timer' | 'auto';
export type SyncTargetType = 'liked' | 'playlist';

export interface SyncPolicy {
  allowDeletions: boolean;
  maxDeleteRatio: number;
  syncLiked: boolean;
}

export type NotificationEventType =
  | 'sync_completed'
  | 'uncertain_matches'
  | 'sync_failed'
  | 'auth_expired'
  | 'rate_limited';

export type AuthType = 'oauth' | 'qr' | 'cookie';

export type AccountStatus = 'connected' | 'expired' | 'error';

export type SnapshotReason = 'pre_sync' | 'pre_restore' | 'pre_approve' | 'manual';
