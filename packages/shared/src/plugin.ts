import type {
  AuthType,
  PlatformId,
  Playlist,
  RateLimitConfig,
  Track,
} from './types.js';

export interface ConfigFieldSchema {
  key: string;
  label: string;
  type: 'text' | 'password' | 'url' | 'number';
  placeholder?: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
}

export interface PluginManifest {
  id: PlatformId;
  name: string;
  version: string;
  description: string;
  ready: boolean;
  authMethods: AuthType[];
  defaultRateLimit: RateLimitConfig;
  configSchema: ConfigFieldSchema[];
}

export interface PluginLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface PluginRuntimeContext {
  config: Record<string, unknown>;
  fetchWithLimit: <T>(accountId: string | null, fn: () => Promise<T>) => Promise<T>;
  reportRateLimit: (retryAfterMs?: number, reason?: string) => void;
  logger: PluginLogger;
}

export interface PluginAccountContext {
  accountId: string;
  externalUserId: string;
  credentials: Record<string, unknown>;
  onCredentialsUpdated: (creds: Record<string, unknown>) => Promise<void>;
}

export interface AccountProfile {
  externalUserId: string;
  displayName: string;
  avatarUrl?: string;
}

export interface QrStartResult {
  key: string;
  qrUrl: string;
  qrImageDataUrl?: string;
}

export type QrPollStatus = 'waiting' | 'scanned' | 'authorized' | 'expired';

export interface QrPollResult {
  status: QrPollStatus;
  message?: string;
  profile?: AccountProfile;
  credentials?: Record<string, unknown>;
}

export interface OAuthExchangeResult {
  profile: AccountProfile;
  credentials: Record<string, unknown>;
}

export interface CookieValidationResult {
  profile: AccountProfile;
  credentials: Record<string, unknown>;
}

export interface MusicPlatformPlugin {
  readonly manifest: PluginManifest;
  init(ctx: PluginRuntimeContext): Promise<void>;
  dispose(): Promise<void>;

  getOAuthUrl?(state: string, redirectUri: string): string;
  exchangeOAuthCode?(code: string, redirectUri: string): Promise<OAuthExchangeResult>;
  startQrLogin?(): Promise<QrStartResult>;
  pollQrLogin?(key: string): Promise<QrPollResult>;
  validateCookie?(cookie: string): Promise<CookieValidationResult>;

  verifyAccount(acct: PluginAccountContext): Promise<AccountProfile>;
  listPlaylists(acct: PluginAccountContext): Promise<Playlist[]>;
  getPlaylistFingerprint(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<string>;
  getPlaylistTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<Track[]>;
  searchTracks(
    acct: PluginAccountContext,
    query: string,
    limit?: number
  ): Promise<Track[]>;
  addTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void>;
  removeTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void>;
  createPlaylist(
    acct: PluginAccountContext,
    name: string,
    description?: string
  ): Promise<Playlist>;
}
