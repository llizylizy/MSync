import {
  RateLimitError,
  fetchWithRetry,
  type AccountProfile,
  type CookieValidationResult,
  type MusicPlatformPlugin,
  type Playlist,
  type PluginAccountContext,
  type PluginManifest,
  type PluginRuntimeContext,
  type QrPollResult,
  type QrStartResult,
  type Track,
} from '@msync/shared';
import { createDeviceId, eapiEncrypt, weapiEncrypt } from './crypto.js';
export { eapiEncrypt, weapiEncrypt };

const NETEASE_BASE = 'https://music.163.com';
const NETEASE_INTERFACE_BASE = 'https://interface.music.163.com';
const EAPI_APPVER = '3.0.18.203152';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.0.18.203152';
const QR_SESSION_TTL_MS = 15 * 60 * 1000;
const RISK_CONTROL_CODES = new Set([-460, -462, 405, 429, 509]);
const DEFAULT_RISK_COOLDOWN_MINUTES = 30;
const MAX_BACKOFF_COOLDOWN_MINUTES = 240;

interface NeteaseCreds {
  cookie: string;
  csrfToken?: string;
}

interface NeteaseSongRaw {
  id: number | string;
  name: string;
  dt?: number;
  duration?: number;
  ar?: Array<{ name: string }>;
  artists?: Array<{ name: string }>;
  al?: { name?: string; picUrl?: string; publishTime?: number };
  album?: { name?: string; picUrl?: string; publishTime?: number };
  publishTime?: number;
}

function normalizeCookieInput(raw: string): NeteaseCreds {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Netease cookie cannot be empty');
  }
  const hasMusicU = /MUSIC_U=([^;\s]+)/i.exec(trimmed);
  const csrfMatch = /__csrf=([^;\s]+)/i.exec(trimmed);
  if (hasMusicU) {
    const musicU = hasMusicU[1]!;
    const csrf = csrfMatch?.[1] ?? '';
    const cookie = csrf
      ? `MUSIC_U=${musicU}; __csrf=${csrf}; os=pc`
      : `MUSIC_U=${musicU}; os=pc`;
    return { cookie, csrfToken: csrf };
  }
  // Treat raw token as MUSIC_U value
  return {
    cookie: `MUSIC_U=${trimmed}; os=pc`,
    csrfToken: '',
  };
}

function extractSetCookies(res: Response): {
  musicU?: string;
  csrf?: string;
  nmtid?: string;
  fullCookie?: string;
} {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const rawCookies = typeof getSetCookie === 'function'
    ? getSetCookie.call(res.headers)
    : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')!]
      : [];

  let musicU: string | undefined;
  let csrf: string | undefined;
  let nmtid: string | undefined;
  const parts: string[] = [];

  for (const entry of rawCookies) {
    const kv = entry.split(';')[0]?.trim();
    if (!kv) continue;
    parts.push(kv);
    const mU = /^MUSIC_U=(.+)$/i.exec(kv);
    if (mU) musicU = mU[1];
    const mCsrf = /^__csrf=(.+)$/i.exec(kv);
    if (mCsrf) csrf = mCsrf[1];
    const mNmtid = /^NMTID=(.+)$/i.exec(kv);
    if (mNmtid) nmtid = mNmtid[1];
  }

  if (musicU) {
    return {
      musicU,
      csrf,
      nmtid,
      fullCookie: csrf ? `MUSIC_U=${musicU}; __csrf=${csrf}; os=pc` : `MUSIC_U=${musicU}; os=pc`,
    };
  }
  return {
    musicU,
    csrf,
    nmtid,
    fullCookie: parts.length > 0 ? parts.join('; ') : undefined,
  };
}

function mapNeteaseSong(raw: NeteaseSongRaw, position?: number): Track {
  const artists = (raw.ar ?? raw.artists ?? []).map((a) => a.name).filter(Boolean);
  const albumName = raw.al?.name ?? raw.album?.name ?? '';
  const coverUrl = raw.al?.picUrl ?? raw.album?.picUrl;
  const durationMs = Number(raw.dt ?? raw.duration ?? 0);
  const publishMs = Number(raw.publishTime ?? raw.al?.publishTime ?? raw.album?.publishTime ?? 0);
  const releaseDate =
    publishMs > 0 ? new Date(publishMs).toISOString().slice(0, 10) : undefined;
  const id = String(raw.id);

  return {
    externalId: id,
    platform: 'netease',
    title: raw.name ?? 'Unknown Track',
    artists,
    album: albumName,
    durationMs,
    coverUrl,
    externalUrl: `https://music.163.com/#/song?id=${id}`,
    position,
    releaseDate,
  };
}

export class NeteasePlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest = {
    id: 'netease',
    name: 'Netease Cloud Music',
    version: '1.0.0',
    description:
      'Sync Liked Songs and Playlists with Netease Cloud Music via self-contained QR / MUSIC_U cookie login or an optional external NeteaseCloudMusicApi server.',
    ready: true,
    authMethods: ['qr', 'cookie'],
    defaultRateLimit: {
      requestsPerMinute: 20,
      maxConcurrency: 1,
      minDelayMs: 1200,
      jitterMs: 500,
    },
    configSchema: [
      {
        key: 'externalApiUrl',
        label: 'External NeteaseCloudMusicApi URL (optional)',
        type: 'url',
        placeholder: 'http://netease-api:3000 (leave empty for built-in client)',
        description:
          'Optional: point to a self-hosted NeteaseCloudMusicApi instance, or leave empty to use MSync built-in WEAPI client.',
      },
      {
        key: 'riskControlCooldownMinutes',
        label: 'Risk Control Cooldown (minutes)',
        type: 'number',
        placeholder: '30',
        description:
          'Base cooldown after Netease risk control (-460 / -462 / 405 / 429). Doubles on consecutive hits up to 4 hours.',
      },
    ],
  };

  private ctx: PluginRuntimeContext | null = null;
  private riskControlStrikes = 0;
  private qrSessions = new Map<string, { deviceId: string; nmtid?: string; createdAt: number }>();
  // shortcut: in-memory liked playlist ID per user, clear if Netease ever rotates specialType=5 IDs
  private readonly likedPlaylistIds = new Map<string, string>();
  private readonly detailMemo = new Map<
    string,
    { expiresAt: number; data: { trackIds: Array<{ id: number | string }>; trackCount: number; trackUpdateTime: number } }
  >();

  async init(ctx: PluginRuntimeContext): Promise<void> {
    this.ctx = ctx;
  }

  async dispose(): Promise<void> {
    this.riskControlStrikes = 0;
    this.qrSessions.clear();
    this.likedPlaylistIds.clear();
    this.detailMemo.clear();
    this.ctx = null;
  }

  private pruneQrSessions(): void {
    const cutoff = Date.now() - QR_SESSION_TTL_MS;
    for (const [key, session] of this.qrSessions.entries()) {
      if (session.createdAt < cutoff) {
        this.qrSessions.delete(key);
      }
    }
  }

  private requireCtx(): PluginRuntimeContext {
    if (!this.ctx) throw new Error('Netease plugin is not initialized');
    return this.ctx;
  }

  private getExternalBaseUrl(): string | null {
    const raw = String(this.requireCtx().config.externalApiUrl ?? '').trim();
    return raw ? raw.replace(/\/+$/, '') : null;
  }

  private getBaseCooldownMinutes(): number {
    const parsed = Number(this.requireCtx().config.riskControlCooldownMinutes);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return DEFAULT_RISK_COOLDOWN_MINUTES;
    }
    return Math.min(Math.max(Math.round(parsed), 1), 1440);
  }

  private triggerRiskControlCooldown(code: number | string, detail?: string): never {
    const ctx = this.requireCtx();
    this.riskControlStrikes += 1;
    const baseMin = this.getBaseCooldownMinutes();
    const maxMin = Math.max(baseMin, MAX_BACKOFF_COOLDOWN_MINUTES);
    const cooldownMin = Math.min(baseMin * 2 ** (this.riskControlStrikes - 1), maxMin);
    const cooldownMs = cooldownMin * 60_000;
    const resumeAt = new Date(Date.now() + cooldownMs).toISOString();
    ctx.reportRateLimit(cooldownMs, `Netease risk control code=${code}`);
    const detailText = detail ? `: ${detail}` : '';
    throw new RateLimitError(
      `Netease risk control triggered (code=${code}${detailText}). Cooling down for ${cooldownMin}m until ${resumeAt}.`,
      cooldownMs,
      'netease'
    );
  }

  private async weapiRequest<T>(
    accountId: string | null,
    weapiPath: string,
    payload: Record<string, unknown>,
    creds?: NeteaseCreds
  ): Promise<{ data: T; response: Response }> {
    const ctx = this.requireCtx();
    const csrf = creds?.csrfToken ?? '';
    const encrypted = weapiEncrypt({ ...payload, csrf_token: csrf });
    const body = new URLSearchParams({
      params: encrypted.params,
      encSecKey: encrypted.encSecKey,
    }).toString();

    const url = `${NETEASE_BASE}${weapiPath}${weapiPath.includes('?') ? '&' : '?'}csrf_token=${encodeURIComponent(csrf)}`;

    const response = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://music.163.com/',
          Origin: 'https://music.163.com',
          'User-Agent': DEFAULT_UA,
          Cookie: creds?.cookie ?? 'os=pc;',
        },
        body,
      })
    );

    if (response.status === 429 || response.status === 405) {
      this.triggerRiskControlCooldown(`HTTP ${response.status}`);
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Netease HTTP ${response.status}: ${text.slice(0, 300)}`);
    }

    const data = (await response.json()) as T & { code?: number; message?: string; msg?: string };
    if (data && typeof data === 'object' && typeof data.code === 'number' && RISK_CONTROL_CODES.has(data.code)) {
      this.triggerRiskControlCooldown(data.code, data.message ?? data.msg);
    }

    this.riskControlStrikes = 0;
    return { data, response };
  }

  private async eapiRequest<T>(
    accountId: string | null,
    apiPath: string,
    payload: Record<string, unknown>,
    opts?: { creds?: NeteaseCreds; deviceId?: string; nmtid?: string; skipCooldown?: boolean }
  ): Promise<{ data: T; response: Response }> {
    const ctx = this.requireCtx();
    const csrf = opts?.creds?.csrfToken ?? '';
    const deviceId = opts?.deviceId ?? createDeviceId();
    const eapiPath = apiPath.replace(/^\/api\//, '/eapi/');
    const url = `${NETEASE_INTERFACE_BASE}${eapiPath}`;
    const header = {
      osver: '10.0.22631',
      deviceId,
      os: 'pc',
      appver: EAPI_APPVER,
      versioncode: '140',
      mobilename: '',
      buildver: String(Math.floor(Date.now() / 1000)),
      resolution: '1920x1080',
      __csrf: csrf,
      channel: '',
      requestId: `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`,
    };

    const encrypted = eapiEncrypt(apiPath, { ...payload, header: JSON.stringify(header) });
    const body = new URLSearchParams({ params: encrypted.params }).toString();

    const cookieParts = [`os=pc`, `appver=${EAPI_APPVER}`, `deviceId=${deviceId}`];
    if (opts?.nmtid) {
      cookieParts.push(`NMTID=${opts.nmtid}`);
    }
    if (opts?.creds?.cookie) {
      const extra = opts.creds.cookie.replace(/;\s*$/, '').trim();
      if (extra) cookieParts.push(extra);
    }

    const response = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': DESKTOP_UA,
          Cookie: cookieParts.join('; '),
        },
        body,
      })
    );

    if (response.status === 429 || response.status === 405) {
      if (!opts?.skipCooldown) {
        this.triggerRiskControlCooldown(`HTTP ${response.status}`);
      }
      throw new Error(`Netease rate limited (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Netease HTTP ${response.status}: ${text.slice(0, 300)}`);
    }

    const data = (await response.json()) as T & { code?: number; message?: string; msg?: string };
    if (data && typeof data === 'object' && typeof data.code === 'number' && RISK_CONTROL_CODES.has(data.code)) {
      const msg = data.message ?? data.msg;
      if (!opts?.skipCooldown) {
        this.triggerRiskControlCooldown(data.code, msg);
      }
      const detail = msg ? `: ${msg}` : '';
      throw new Error(`Netease risk control triggered (code=${data.code}${detail}). Try again or use Cookie login.`);
    }

    this.riskControlStrikes = 0;
    return { data, response };
  }

  private async externalRequest<T>(
    accountId: string | null,
    endpoint: string,
    params: Record<string, string | number | undefined>,
    cookie?: string
  ): Promise<T> {
    const ctx = this.requireCtx();
    const base = this.getExternalBaseUrl()!;
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) search.set(k, String(v));
    }
    if (cookie) search.set('cookie', cookie);
    search.set('timestamp', String(Date.now()));

    const res = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(`${base}${endpoint}?${search.toString()}`, {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_UA },
      })
    );
    if (res.status === 429 || res.status === 405) {
      this.triggerRiskControlCooldown(`HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`External Netease API error (${res.status})`);
    }
    const data = (await res.json()) as T & {
      code?: number;
      message?: string;
      msg?: string;
      body?: { code?: number; message?: string; msg?: string };
    };
    const code = data?.body?.code ?? data?.code;
    if (typeof code === 'number' && RISK_CONTROL_CODES.has(code)) {
      this.triggerRiskControlCooldown(
        code,
        data.body?.message ?? data.body?.msg ?? data.message ?? data.msg
      );
    }
    this.riskControlStrikes = 0;
    return data;
  }

  async startQrLogin(): Promise<QrStartResult> {
    const external = this.getExternalBaseUrl();
    if (external) {
      const res = await this.externalRequest<{ data?: { unikey?: string }; unikey?: string }>(
        null,
        '/login/qr/key',
        {}
      );
      const key = res.data?.unikey ?? res.unikey;
      if (!key) throw new Error('Failed to generate Netease QR key');
      return { key, qrUrl: `https://music.163.com/login?codekey=${key}` };
    }

    this.pruneQrSessions();
    const deviceId = createDeviceId();
    const { data, response } = await this.eapiRequest<{ code: number; unikey?: string; message?: string }>(
      null,
      '/api/login/qrcode/unikey',
      { type: 3 },
      { deviceId, skipCooldown: true }
    );
    if (!data.unikey) {
      throw new Error(
        `Failed to generate Netease QR key (code=${data.code}${data.message ? `: ${data.message}` : ''})`
      );
    }
    this.qrSessions.set(data.unikey, {
      deviceId,
      nmtid: extractSetCookies(response).nmtid,
      createdAt: Date.now(),
    });
    return {
      key: data.unikey,
      qrUrl: `https://music.163.com/login?codekey=${data.unikey}`,
    };
  }

  async pollQrLogin(key: string): Promise<QrPollResult> {
    const external = this.getExternalBaseUrl();
    if (external) {
      const res = await this.externalRequest<{ code: number; cookie?: string; message?: string }>(
        null,
        '/login/qr/check',
        { key }
      );
      if (res.code === 800) return { status: 'expired', message: res.message ?? 'QR code expired' };
      if (res.code === 801) return { status: 'waiting', message: res.message ?? 'Waiting for scan' };
      if (res.code === 802) return { status: 'scanned', message: res.message ?? 'Scanned, confirm in app' };
      if (res.code === 803 && res.cookie) {
        const validated = await this.validateCookie(res.cookie);
        return {
          status: 'authorized',
          profile: validated.profile,
          credentials: validated.credentials,
        };
      }
      if (res.code === -462 || res.code === 8821 || res.code < 0) {
        const detail = res.message ? `: ${res.message}` : '';
        throw new Error(`Netease QR login blocked (code=${res.code}${detail}). Try regenerating or use Cookie login.`);
      }
      return { status: 'waiting', message: res.message };
    }

    const session = this.qrSessions.get(key);
    const { data, response } = await this.eapiRequest<{ code: number; message?: string }>(
      null,
      '/api/login/qrcode/client/login',
      { key, type: 3 },
      { deviceId: session?.deviceId, nmtid: session?.nmtid, skipCooldown: true }
    );

    if (data.code === 800) {
      this.qrSessions.delete(key);
      return { status: 'expired', message: data.message ?? 'QR code expired' };
    }
    if (data.code === 801) {
      return { status: 'waiting', message: data.message ?? 'Waiting for scan' };
    }
    if (data.code === 802) {
      return { status: 'scanned', message: data.message ?? 'Scanned — confirm login on phone' };
    }
    if (data.code === 803) {
      this.qrSessions.delete(key);
      const extracted = extractSetCookies(response);
      if (!extracted.fullCookie) {
        throw new Error('QR login authorized but Netease did not return session cookies');
      }
      const validated = await this.validateCookie(extracted.fullCookie);
      return {
        status: 'authorized',
        profile: validated.profile,
        credentials: validated.credentials,
      };
    }
    if (data.code === 8821 || data.code < 0) {
      this.qrSessions.delete(key);
      const detail = data.message ? `: ${data.message}` : '';
      throw new Error(`Netease QR login blocked (code=${data.code}${detail}). Try regenerating or use Cookie login.`);
    }

    return { status: 'waiting', message: data.message ?? `Code ${data.code}` };
  }

  async validateCookie(cookieInput: string): Promise<CookieValidationResult> {
    const creds = normalizeCookieInput(cookieInput);
    const profile = await this.fetchAccountProfile(null, creds);
    return {
      profile,
      credentials: creds as unknown as Record<string, unknown>,
    };
  }

  private async fetchAccountProfile(
    accountId: string | null,
    creds: NeteaseCreds
  ): Promise<AccountProfile> {
    const external = this.getExternalBaseUrl();
    const res = external
      ? await this.externalRequest<{
          code: number;
          account?: { id?: number | string };
          profile?: { userId?: number | string; nickname?: string; avatarUrl?: string };
        }>(accountId, '/user/account', {}, creds.cookie)
      : (
          await this.weapiRequest<{
            code: number;
            account?: { id?: number | string };
            profile?: { userId?: number | string; nickname?: string; avatarUrl?: string };
          }>(accountId, '/weapi/nuser/account/get', {}, creds)
        ).data;

    const uid = res.profile?.userId ?? res.account?.id;
    if (!uid) {
      throw new Error('Netease session invalid or expired (no user profile returned)');
    }
    return {
      externalUserId: String(uid),
      displayName: res.profile?.nickname || `Netease User ${uid}`,
      avatarUrl: res.profile?.avatarUrl,
    };
  }

  private credsFromAcct(acct: PluginAccountContext): NeteaseCreds {
    const raw = acct.credentials as Partial<NeteaseCreds>;
    if (!raw?.cookie) {
      throw new Error('Netease account credentials missing');
    }
    return { cookie: raw.cookie, csrfToken: raw.csrfToken ?? '' };
  }

  async verifyAccount(acct: PluginAccountContext): Promise<AccountProfile> {
    return this.fetchAccountProfile(acct.accountId, this.credsFromAcct(acct));
  }

  async listPlaylists(acct: PluginAccountContext): Promise<Playlist[]> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const res = external
      ? await this.externalRequest<{
          code: number;
          playlist?: Array<{
            id: number | string;
            name: string;
            description?: string;
            trackCount: number;
            specialType?: number;
            coverImgUrl?: string;
            trackUpdateTime?: number;
          }>;
        }>(acct.accountId, '/user/playlist', { uid: acct.externalUserId, limit: 1000 }, creds.cookie)
      : (
          await this.weapiRequest<{
            code: number;
            playlist?: Array<{
              id: number | string;
              name: string;
              description?: string;
              trackCount: number;
              specialType?: number;
              coverImgUrl?: string;
              trackUpdateTime?: number;
            }>;
          }>(
            acct.accountId,
            '/weapi/user/playlist',
            { uid: acct.externalUserId, offset: 0, limit: 1000, includeVideo: true },
            creds
          )
        ).data;

    const mapped = (res.playlist ?? []).map((pl) => ({
      externalId: String(pl.id),
      platform: 'netease' as const,
      name: pl.name,
      description: pl.description ?? undefined,
      trackCount: Number(pl.trackCount ?? 0),
      isLikedPlaylist: pl.specialType === 5,
      coverUrl: pl.coverImgUrl,
      fingerprint: `${pl.trackUpdateTime ?? 0}:${pl.trackCount ?? 0}`,
    }));
    const liked = mapped.find((p) => p.isLikedPlaylist) ?? mapped[0];
    if (liked) {
      this.likedPlaylistIds.set(acct.accountId, liked.externalId);
    }
    return mapped;
  }

  private async resolvePlaylistId(acct: PluginAccountContext, playlistId: string, isLiked: boolean): Promise<string> {
    if (!isLiked && playlistId !== 'liked') return playlistId;
    const cached = this.likedPlaylistIds.get(acct.accountId);
    if (cached) return cached;
    const playlists = await this.listPlaylists(acct);
    const liked = playlists.find((p) => p.isLikedPlaylist) ?? playlists[0];
    if (!liked) {
      throw new Error('Could not find Netease Liked Songs playlist');
    }
    this.likedPlaylistIds.set(acct.accountId, liked.externalId);
    return liked.externalId;
  }

  private async fetchPlaylistDetail(
    acct: PluginAccountContext,
    realPlaylistId: string
  ): Promise<{
    trackIds: Array<{ id: number | string }>;
    trackCount: number;
    trackUpdateTime: number;
  }> {
    const memoKey = `${acct.accountId}:${realPlaylistId}`;
    const memo = this.detailMemo.get(memoKey);
    if (memo && memo.expiresAt > Date.now()) {
      return memo.data;
    }

    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const res = external
      ? await this.externalRequest<{
          code: number;
          playlist?: {
            trackIds?: Array<{ id: number | string }>;
            trackCount?: number;
            trackUpdateTime?: number;
          };
        }>(acct.accountId, '/playlist/detail', { id: realPlaylistId }, creds.cookie)
      : (
          await this.weapiRequest<{
            code: number;
            playlist?: {
              trackIds?: Array<{ id: number | string }>;
              trackCount?: number;
              trackUpdateTime?: number;
            };
          }>(
            acct.accountId,
            '/weapi/v6/playlist/detail',
            { id: realPlaylistId, n: 100000, s: 8 },
            creds
          )
        ).data;

    if (!res.playlist) {
      throw new Error(`Netease playlist ${realPlaylistId} not found (code=${res.code})`);
    }
    const data = {
      trackIds: res.playlist.trackIds ?? [],
      trackCount: Number(res.playlist.trackCount ?? res.playlist.trackIds?.length ?? 0),
      trackUpdateTime: Number(res.playlist.trackUpdateTime ?? 0),
    };
    this.detailMemo.set(memoKey, { expiresAt: Date.now() + 5000, data });
    return data;
  }

  async getPlaylistFingerprint(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<string> {
    const realId = await this.resolvePlaylistId(acct, playlistId, isLiked);
    const detail = await this.fetchPlaylistDetail(acct, realId);
    const headIds = detail.trackIds.slice(0, 3).map((t) => t.id).join(',');
    return `${detail.trackUpdateTime}:${detail.trackCount}:${headIds}`;
  }

  async getPlaylistTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<Track[]> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const realId = await this.resolvePlaylistId(acct, playlistId, isLiked);
    const detail = await this.fetchPlaylistDetail(acct, realId);
    const ids = detail.trackIds.map((t) => String(t.id));
    if (ids.length === 0) return [];

    const tracks: Track[] = [];
    let position = 0;

    // Fetch full song metadata in safe chunks of 200
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const res = external
        ? await this.externalRequest<{ songs?: NeteaseSongRaw[] }>(
            acct.accountId,
            '/song/detail',
            { ids: chunk.join(',') },
            creds.cookie
          )
        : (
            await this.weapiRequest<{ songs?: NeteaseSongRaw[] }>(
              acct.accountId,
              '/weapi/v3/song/detail',
              { c: JSON.stringify(chunk.map((id) => ({ id: Number(id) }))) },
              creds
            )
          ).data;

      for (const song of res.songs ?? []) {
        tracks.push(mapNeteaseSong(song, position));
        position += 1;
      }
    }

    return tracks;
  }

  async searchTracks(
    acct: PluginAccountContext,
    query: string,
    limit = 10
  ): Promise<Track[]> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const safeLimit = Math.min(Math.max(limit, 1), 20);

    const res = external
      ? await this.externalRequest<{ result?: { songs?: NeteaseSongRaw[] } }>(
          acct.accountId,
          '/cloudsearch',
          { keywords: query, type: 1, limit: safeLimit },
          creds.cookie
        )
      : (
          await this.weapiRequest<{ result?: { songs?: NeteaseSongRaw[] } }>(
            acct.accountId,
            '/weapi/cloudsearch/get/web',
            { s: query, type: 1, limit: safeLimit, offset: 0, total: true },
            creds
          )
        ).data;

    return (res.result?.songs ?? []).map((song) => mapNeteaseSong(song));
  }

  private async manipulateTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    op: 'add' | 'del',
    trackIds: string[]
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const realId = await this.resolvePlaylistId(acct, playlistId, isLiked);
    this.detailMemo.delete(`${acct.accountId}:${realId}`);

    for (let i = 0; i < trackIds.length; i += 50) {
      const chunk = trackIds.slice(i, i + 50);
      if (external) {
        const res = await this.externalRequest<{ status?: number; body?: { code?: number }; code?: number }>(
          acct.accountId,
          '/playlist/tracks',
          { op, pid: realId, tracks: chunk.join(',') },
          creds.cookie
        );
        const code = res.body?.code ?? res.code ?? 200;
        if (code !== 200) {
          throw new Error(`Netease playlist ${op} tracks failed (code=${code})`);
        }
      } else {
        const { data } = await this.weapiRequest<{ code: number; message?: string }>(
          acct.accountId,
          '/weapi/playlist/manipulate/tracks',
          {
            op,
            pid: realId,
            trackIds: JSON.stringify(chunk.map((id) => Number(id))),
            imme: 'true',
          },
          creds
        );
        if (data.code !== 200) {
          throw new Error(`Netease playlist ${op} tracks failed (code=${data.code}): ${data.message ?? ''}`);
        }
      }
    }
  }

  async addTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    await this.manipulateTracks(acct, playlistId, isLiked, 'add', trackIds);
  }

  async removeTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    await this.manipulateTracks(acct, playlistId, isLiked, 'del', trackIds);
  }

  async createPlaylist(
    acct: PluginAccountContext,
    name: string
  ): Promise<Playlist> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const res = external
      ? await this.externalRequest<{ code: number; id?: number | string; playlist?: { id: number | string; name: string } }>(
          acct.accountId,
          '/playlist/create',
          { name, privacy: 10 },
          creds.cookie
        )
      : (
          await this.weapiRequest<{ code: number; id?: number | string; playlist?: { id: number | string; name: string } }>(
            acct.accountId,
            '/weapi/playlist/create',
            { name, privacy: 10, type: 'NORMAL' },
            creds
          )
        ).data;

    const id = String(res.playlist?.id ?? res.id ?? '');
    if (!id) {
      throw new Error(`Failed to create Netease playlist (code=${res.code})`);
    }
    return {
      externalId: id,
      platform: 'netease',
      name,
      trackCount: 0,
      isLikedPlaylist: false,
    };
  }
}

export function createNeteasePlugin(): MusicPlatformPlugin {
  return new NeteasePlugin();
}
