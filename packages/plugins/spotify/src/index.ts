import {
  RateLimitError,
  fetchWithRetry,
  type AccountProfile,
  type MusicPlatformPlugin,
  type OAuthExchangeResult,
  type Playlist,
  type PluginAccountContext,
  type PluginManifest,
  type PluginRuntimeContext,
  type Track,
} from '@msync/shared';

const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_ACCOUNTS_BASE = 'https://accounts.spotify.com';
const LIKED_PLAYLIST_ID = 'liked';

const SCOPES = [
  'user-read-private',
  'user-read-email',
  'user-library-read',
  'user-library-modify',
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-public',
  'playlist-modify-private',
].join(' ');

interface SpotifyCreds {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface SpotifyApiTrack {
  id: string | null;
  type?: string;
  name: string;
  duration_ms: number;
  is_local?: boolean;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
  artists?: Array<{ name: string }>;
  album?: { name: string; release_date?: string; images?: Array<{ url: string }> };
}

function toTrackUri(id: string): string {
  return id.startsWith('spotify:track:') ? id : `spotify:track:${id}`;
}

function mapSpotifyTrack(raw: SpotifyApiTrack, position?: number): Track | null {
  if (!raw || !raw.id || raw.is_local || (raw.type && raw.type !== 'track')) return null;
  return {
    externalId: raw.id,
    platform: 'spotify',
    title: raw.name ?? 'Unknown Track',
    artists: (raw.artists ?? []).map((a) => a.name).filter(Boolean),
    album: raw.album?.name ?? '',
    durationMs: Number(raw.duration_ms ?? 0),
    isrc: raw.external_ids?.isrc,
    coverUrl: raw.album?.images?.[0]?.url,
    externalUrl: raw.external_urls?.spotify,
    position,
    releaseDate: raw.album?.release_date,
  };
}

export class SpotifyPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest = {
    id: 'spotify',
    name: 'Spotify',
    version: '1.0.0',
    description: 'Sync Liked Songs and Playlists with Spotify via the official Web API.',
    ready: true,
    authMethods: ['oauth'],
    defaultRateLimit: {
      requestsPerMinute: 12,
      maxConcurrency: 1,
      minDelayMs: 1200,
      jitterMs: 300,
      maxSearchesPerRun: 120,
    },
    configSchema: [
      {
        key: 'clientId',
        label: 'Spotify Client ID',
        type: 'text',
        placeholder: 'Enter your Spotify App Client ID',
        required: true,
      },
      {
        key: 'clientSecret',
        label: 'Spotify Client Secret',
        type: 'password',
        placeholder: 'Enter your Spotify App Client Secret',
        required: true,
        secret: true,
      },
      {
        key: 'redirectUri',
        label: 'OAuth Redirect URI (optional override)',
        type: 'url',
        placeholder: 'http://127.0.0.1:3000/api/plugins/spotify/oauth/callback',
        description:
          'Must match the Redirect URI in your Spotify Developer Dashboard (Spotify requires 127.0.0.1 instead of localhost for local HTTP).',
      },
    ],
  };

  private ctx: PluginRuntimeContext | null = null;

  async init(ctx: PluginRuntimeContext): Promise<void> {
    this.ctx = ctx;
  }

  async dispose(): Promise<void> {
    this.ctx = null;
  }

  private requireCtx(): PluginRuntimeContext {
    if (!this.ctx) throw new Error('Spotify plugin is not initialized');
    return this.ctx;
  }

  private getClientCredentials(): { clientId: string; clientSecret: string } {
    const ctx = this.requireCtx();
    const clientId = String(ctx.config.clientId ?? '').trim();
    const clientSecret = String(ctx.config.clientSecret ?? '').trim();
    if (!clientId || !clientSecret) {
      throw new Error('Spotify Client ID and Client Secret must be configured in Plugin Settings');
    }
    return { clientId, clientSecret };
  }

  getOAuthUrl(state: string, redirectUri: string): string {
    const { clientId } = this.getClientCredentials();
    const effectiveRedirect = String(this.requireCtx().config.redirectUri ?? '').trim() || redirectUri;
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: SCOPES,
      redirect_uri: effectiveRedirect,
      state,
      show_dialog: 'true',
    });
    return `${SPOTIFY_ACCOUNTS_BASE}/authorize?${params.toString()}`;
  }

  async exchangeOAuthCode(code: string, redirectUri: string): Promise<OAuthExchangeResult> {
    const ctx = this.requireCtx();
    const { clientId, clientSecret } = this.getClientCredentials();
    const effectiveRedirect = String(ctx.config.redirectUri ?? '').trim() || redirectUri;

    const tokenRes = await ctx.fetchWithLimit(null, async () => {
      const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      const res = await fetch(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: effectiveRedirect,
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Spotify OAuth token exchange failed (${res.status}): ${text}`);
      }
      return (await res.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
      };
    });

    const creds: SpotifyCreds = {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      expiresAt: Date.now() + tokenRes.expires_in * 1000,
    };

    const profile = await this.fetchMe(null, creds);
    return {
      profile,
      credentials: creds as unknown as Record<string, unknown>,
    };
  }

  private async refreshAccessToken(acct: PluginAccountContext, creds: SpotifyCreds): Promise<SpotifyCreds> {
    const ctx = this.requireCtx();
    const { clientId, clientSecret } = this.getClientCredentials();
    if (!creds.refreshToken) {
      throw new Error('Spotify refresh token missing; please reconnect account');
    }

    const tokenRes = await ctx.fetchWithLimit(acct.accountId, async () => {
      const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      const res = await fetchWithRetry(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: creds.refreshToken,
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Spotify token refresh failed (${res.status}): ${text}`);
      }
      return (await res.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };
    });

    const updated: SpotifyCreds = {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token ?? creds.refreshToken,
      expiresAt: Date.now() + tokenRes.expires_in * 1000,
    };
    acct.credentials = updated as unknown as Record<string, unknown>;
    await acct.onCredentialsUpdated(acct.credentials);
    return updated;
  }

  private async apiRequest<T>(
    acct: PluginAccountContext | null,
    directCreds: SpotifyCreds | null,
    path: string,
    init: RequestInit = {},
    retried = false
  ): Promise<T> {
    const ctx = this.requireCtx();
    let creds = directCreds ?? (acct?.credentials as unknown as SpotifyCreds);
    if (!creds?.accessToken) {
      throw new Error('Spotify account credentials missing');
    }

    if (acct && creds.expiresAt && Date.now() > creds.expiresAt - 60000) {
      creds = await this.refreshAccessToken(acct, creds);
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${creds.accessToken}`,
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    };
    if (init.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const url = path.startsWith('http') ? path : `${SPOTIFY_API_BASE}${path}`;
    const res = await ctx.fetchWithLimit(acct?.accountId ?? null, () =>
      fetchWithRetry(url, {
        ...init,
        headers,
      })
    );

    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('Retry-After') ?? '10');
      const retryMs = (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 10) * 1000;
      ctx.reportRateLimit(retryMs, 'Spotify API HTTP 429');
      const resumeAt = new Date(Date.now() + retryMs).toISOString();
      throw new RateLimitError(
        `Spotify rate limited (retry after ${Math.ceil(retryMs / 1000)}s, resumes at ${resumeAt})`,
        retryMs,
        'spotify'
      );
    }

    if (res.status === 401 && acct && !retried) {
      const refreshed = await this.refreshAccessToken(acct, creds);
      return this.apiRequest<T>(acct, refreshed, path, init, true);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Spotify API error (${res.status} ${path}): ${text}`);
    }

    if (res.status === 204) {
      return undefined as T;
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  private async fetchMe(
    acct: PluginAccountContext | null,
    directCreds: SpotifyCreds | null
  ): Promise<AccountProfile> {
    const me = await this.apiRequest<{
      id: string;
      display_name?: string;
      images?: Array<{ url: string }>;
    }>(acct, directCreds, '/me');

    return {
      externalUserId: me.id,
      displayName: me.display_name || me.id,
      avatarUrl: me.images?.[0]?.url,
    };
  }

  async verifyAccount(acct: PluginAccountContext): Promise<AccountProfile> {
    return this.fetchMe(acct, null);
  }

  async listPlaylists(acct: PluginAccountContext): Promise<Playlist[]> {
    const likedInfo = await this.apiRequest<{ total: number }>(
      acct,
      null,
      '/me/tracks?limit=1'
    );

    const result: Playlist[] = [
      {
        externalId: LIKED_PLAYLIST_ID,
        platform: 'spotify',
        name: 'Liked Songs',
        description: 'Your Spotify Liked Songs library',
        trackCount: likedInfo.total ?? 0,
        isLikedPlaylist: true,
      },
    ];

    let nextUrl: string | null = '/me/playlists?limit=50';
    while (nextUrl) {
      const page: {
        items: Array<{
          id: string;
          name: string;
          description?: string;
          snapshot_id?: string;
          items?: { total: number };
          tracks?: { total: number };
          images?: Array<{ url: string }>;
        }>;
        next: string | null;
      } = await this.apiRequest(acct, null, nextUrl);

      for (const item of page.items ?? []) {
        result.push({
          externalId: item.id,
          platform: 'spotify',
          name: item.name,
          description: item.description,
          trackCount: item.items?.total ?? item.tracks?.total ?? 0,
          isLikedPlaylist: false,
          coverUrl: item.images?.[0]?.url,
          fingerprint: item.snapshot_id,
        });
      }
      nextUrl = page.next;
    }

    return result;
  }

  async getPlaylistFingerprint(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<string> {
    if (isLiked || playlistId === LIKED_PLAYLIST_ID) {
      const page = await this.apiRequest<{
        total: number;
        items?: Array<{ added_at?: string; track?: { id?: string } }>;
      }>(acct, null, '/me/tracks?limit=1');
      const top = page.items?.[0];
      return `liked:${page.total}:${top?.added_at ?? ''}:${top?.track?.id ?? ''}`;
    }

    const pl = await this.apiRequest<{
      snapshot_id: string;
      items?: { total: number };
      tracks?: { total: number };
    }>(
      acct,
      null,
      `/playlists/${encodeURIComponent(playlistId)}?fields=snapshot_id,items(total),tracks(total)`
    );
    return `${pl.snapshot_id}:${pl.items?.total ?? pl.tracks?.total ?? 0}`;
  }

  async getPlaylistTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<Track[]> {
    const tracks: Track[] = [];
    let nextUrl: string | null =
      isLiked || playlistId === LIKED_PLAYLIST_ID
        ? '/me/tracks?limit=50'
        : `/playlists/${encodeURIComponent(playlistId)}/items?limit=100`;

    let position = 0;
    while (nextUrl) {
      const page: {
        items: Array<{ item?: SpotifyApiTrack | null; track?: SpotifyApiTrack | null }>;
        next: string | null;
      } = await this.apiRequest(acct, null, nextUrl);

      for (const entry of page.items ?? []) {
        const raw = entry?.item ?? entry?.track;
        if (!raw) continue;
        const mapped = mapSpotifyTrack(raw, position);
        if (mapped) {
          tracks.push(mapped);
          position += 1;
        }
      }
      nextUrl = page.next;
    }
    return tracks;
  }

  async searchTracks(
    acct: PluginAccountContext,
    query: string,
    limit = 10
  ): Promise<Track[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 10);
    const data = await this.apiRequest<{
      tracks?: { items?: SpotifyApiTrack[] };
    }>(
      acct,
      null,
      `/search?${new URLSearchParams({
        q: query,
        type: 'track',
        limit: String(safeLimit),
      }).toString()}`
    );

    const tracks: Track[] = [];
    for (const raw of data.tracks?.items ?? []) {
      const mapped = mapSpotifyTrack(raw);
      if (mapped) tracks.push(mapped);
    }
    return tracks;
  }

  async addTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    if (trackIds.length === 0) return;

    const uris = trackIds.map(toTrackUri);
    if (isLiked || playlistId === LIKED_PLAYLIST_ID) {
      for (let i = 0; i < uris.length; i += 40) {
        const batch = uris.slice(i, i + 40);
        await this.apiRequest(
          acct,
          null,
          `/me/library?${new URLSearchParams({ uris: batch.join(',') }).toString()}`,
          { method: 'PUT' }
        );
      }
      return;
    }

    for (let i = 0; i < uris.length; i += 100) {
      const batch = uris.slice(i, i + 100);
      await this.apiRequest(acct, null, `/playlists/${encodeURIComponent(playlistId)}/items`, {
        method: 'POST',
        body: JSON.stringify({ uris: batch }),
      });
    }
  }

  async removeTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    if (trackIds.length === 0) return;

    if (isLiked || playlistId === LIKED_PLAYLIST_ID) {
      const uris = trackIds.map(toTrackUri);
      for (let i = 0; i < uris.length; i += 40) {
        const batch = uris.slice(i, i + 40);
        await this.apiRequest(
          acct,
          null,
          `/me/library?${new URLSearchParams({ uris: batch.join(',') }).toString()}`,
          { method: 'DELETE' }
        );
      }
      return;
    }

    const itemsPayload = trackIds.map((id) => ({ uri: toTrackUri(id) }));
    for (let i = 0; i < itemsPayload.length; i += 100) {
      const batch = itemsPayload.slice(i, i + 100);
      await this.apiRequest(acct, null, `/playlists/${encodeURIComponent(playlistId)}/items`, {
        method: 'DELETE',
        body: JSON.stringify({ items: batch }),
      });
    }
  }

  async createPlaylist(
    acct: PluginAccountContext,
    name: string,
    description = ''
  ): Promise<Playlist> {
    const created = await this.apiRequest<{
      id: string;
      name: string;
      description?: string;
      snapshot_id?: string;
    }>(acct, null, '/me/playlists', {
      method: 'POST',
      body: JSON.stringify({
        name,
        description,
        public: false,
      }),
    });

    return {
      externalId: created.id,
      platform: 'spotify',
      name: created.name,
      description: created.description,
      trackCount: 0,
      isLikedPlaylist: false,
      fingerprint: created.snapshot_id,
    };
  }
}

export function createSpotifyPlugin(): MusicPlatformPlugin {
  return new SpotifyPlugin();
}
