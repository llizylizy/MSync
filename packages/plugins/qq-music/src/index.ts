import crypto from 'node:crypto';
import {
  fetchWithRetry,
  RateLimitError,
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
import {
  calcGtk,
  cookiesObjectToHeader,
  extractCookieMap,
  hash33,
  int64JsonValue,
  parsePtuiCB,
  parseQQCookie,
  serializeMusicuJson,
  type QQCreds,
} from './crypto.js';
import {
  encodeMqttConnect,
  encodeMqttPingReq,
  encodeMqttPubAck,
  encodeMqttSubscribe,
  parseMqttPacket,
} from './mqtt.js';

export {
  calcGtk,
  cookiesObjectToHeader,
  encodeMqttConnect,
  encodeMqttPingReq,
  encodeMqttPubAck,
  encodeMqttSubscribe,
  extractCookieMap,
  hash33,
  int64JsonValue,
  parseMqttPacket,
  parsePtuiCB,
  parseQQCookie,
  serializeMusicuJson,
};

const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const PROFILE_URL = 'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg';
const MQTT_WS_URL = 'wss://mu.y.qq.com/ws/handshake';
const TME_ANDROID_VERSION = 14090008;
const TME_ANDROID_UA = 'QQMusic 14090008(android 10)';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const QR_SESSION_TTL_MS = 10 * 60 * 1000;
const LIKED_DIR_ID = '201';

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocket;

export interface QQMusicPluginOptions {
  webSocketFactory?: WebSocketFactory;
}

interface UniversalQrSession {
  qrcodeID: string;
  tmeComm: Record<string, unknown>;
  status: 'waiting' | 'scanned' | 'authorized' | 'expired';
  message?: string;
  profile?: AccountProfile;
  credentials?: Record<string, unknown>;
  expiresAt: number;
  ws: WebSocket | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

interface QQSongRaw {
  id?: number | string;
  songid?: number | string;
  mid?: string;
  songmid?: string;
  name?: string;
  songname?: string;
  title?: string;
  interval?: number;
  time_public?: string;
  singer?: Array<{ name?: string }>;
  album?: { name?: string; mid?: string };
  albumname?: string;
  albummid?: string;
}

interface QQPlaylistMeta {
  tid: string;
  dirId: string;
  name: string;
  trackCount: number;
  isLikedPlaylist: boolean;
  coverUrl?: string;
  fingerprint?: string;
}

function mapQQSong(raw: QQSongRaw, position?: number): Track {
  const id = String(raw.id ?? raw.songid ?? '');
  const mid = raw.mid ?? raw.songmid ?? '';
  const title = raw.name ?? raw.title ?? raw.songname ?? 'Unknown Track';
  const artists = (raw.singer ?? []).map((s) => s.name ?? '').filter(Boolean);
  const albumName = raw.album?.name ?? raw.albumname ?? '';
  const albumMid = raw.album?.mid ?? raw.albummid ?? '';
  const coverUrl = albumMid
    ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`
    : undefined;
  const durationMs = Math.max(0, Number(raw.interval ?? 0)) * 1000;
  const releaseDate =
    raw.time_public && /^\d{4}-\d{2}-\d{2}/.test(raw.time_public)
      ? raw.time_public.slice(0, 10)
      : undefined;

  return {
    externalId: id,
    platform: 'qq-music',
    title,
    artists,
    album: albumName,
    durationMs,
    ...(releaseDate ? { releaseDate } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(mid ? { externalUrl: `https://y.qq.com/n/ryqq/songDetail/${mid}` } : {}),
    position,
  };
}

function createSearchId(): string {
  const rand = Math.floor(Math.random() * 100_000_000);
  return `${Date.now()}${rand}`;
}

export class QQMusicPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest = {
    id: 'qq-music',
    name: 'QQ Music',
    version: '1.0.0',
    description:
      'Sync Liked Songs and Playlists with QQ Music via self-contained QQ QR / y.qq.com cookie login or an optional external QQMusicApi server.',
    ready: true,
    authMethods: ['qr', 'cookie'],
    defaultRateLimit: {
      requestsPerMinute: 20,
      maxConcurrency: 1,
      minDelayMs: 1200,
      jitterMs: 400,
      maxSearchesPerRun: 120,
    },
    configSchema: [
      {
        key: 'externalApiUrl',
        label: 'External QQMusicApi URL (optional)',
        type: 'url',
        placeholder: 'http://qqmusic-api:3300 (leave empty for built-in client)',
        description:
          'Optional: point to a self-hosted QQMusicApi server, or leave empty to use MSync built-in client.',
      },
    ],
  };

  private ctx: PluginRuntimeContext | null = null;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly qrSessions = new Map<string, UniversalQrSession>();
  private readonly playlistMetaCache = new Map<string, Map<string, QQPlaylistMeta>>();

  constructor(options: QQMusicPluginOptions = {}) {
    this.webSocketFactory =
      options.webSocketFactory ?? ((url, protocols) => new WebSocket(url, protocols));
  }

  async init(ctx: PluginRuntimeContext): Promise<void> {
    this.ctx = ctx;
  }

  async dispose(): Promise<void> {
    for (const session of this.qrSessions.values()) {
      this.cleanupQrSession(session);
    }
    this.qrSessions.clear();
    this.playlistMetaCache.clear();
    this.ctx = null;
  }

  private requireCtx(): PluginRuntimeContext {
    if (!this.ctx) throw new Error('QQ Music plugin is not initialized');
    return this.ctx;
  }

  private getExternalBaseUrl(): string | null {
    const raw = String(this.requireCtx().config.externalApiUrl ?? '').trim();
    return raw ? raw.replace(/\/+$/, '') : null;
  }

  private credsFromAcct(acct: PluginAccountContext): QQCreds {
    const raw = acct.credentials as Partial<QQCreds>;
    if (!raw?.cookie || !raw?.musickey) {
      throw new Error('QQ Music account credentials missing');
    }
    return {
      uin: String(raw.uin ?? acct.externalUserId ?? ''),
      musickey: String(raw.musickey),
      euin: raw.euin ? String(raw.euin) : undefined,
      loginType: Number(raw.loginType ?? 2),
      cookie: String(raw.cookie),
      refreshKey: raw.refreshKey,
      refreshToken: raw.refreshToken,
      openid: raw.openid,
    };
  }

  private cleanupQrSession(session: UniversalQrSession): void {
    session.closed = true;
    if (session.pingTimer) {
      clearInterval(session.pingTimer);
      session.pingTimer = null;
    }
    if (session.ws) {
      try {
        session.ws.close();
      } catch {
        // ignore close errors
      }
      session.ws = null;
    }
  }

  private pruneQrSessions(): void {
    const now = Date.now();
    for (const [k, s] of this.qrSessions.entries()) {
      if (now > s.expiresAt) {
        this.cleanupQrSession(s);
        this.qrSessions.delete(k);
      }
    }
  }

  private handleHttpThrottle(res: Response, label: string): void {
    if (res.status === 429 || res.status === 403 || res.status === 503) {
      const retryHeader = Number(res.headers.get('retry-after') ?? '');
      const retryAfterMs =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? Math.min(Math.max(retryHeader * 1000, 5000), 120_000)
          : 30_000;
      const reason = `${label} HTTP ${res.status}`;
      this.requireCtx().reportRateLimit(retryAfterMs, reason);
      throw new RateLimitError(`QQ Music rate limited (${reason})`, retryAfterMs, 'qq-music');
    }
  }

  private async musicuRequest<T>(
    accountId: string | null,
    modules: Record<string, { module: string; method: string; param: Record<string, unknown> }>,
    creds?: QQCreds,
    mode: 'web' | 'mobile' = 'web'
  ): Promise<T & { code?: number }> {
    const ctx = this.requireCtx();
    const gtk = creds ? calcGtk(creds.musickey) : 5381;
    const comm =
      mode === 'mobile'
        ? {
            ct: 11,
            cv: TME_ANDROID_VERSION,
            v: TME_ANDROID_VERSION,
            chid: '10003505',
            tmeAppID: 'qqmusic',
            format: 'json',
            ...(creds
              ? {
                  tmeLoginType: String(creds.loginType),
                  qq: creds.uin,
                  uin: creds.uin,
                  authst: creds.musickey,
                }
              : {}),
          }
        : {
            ct: 24,
            cv: 4747474,
            format: 'json',
            inCharset: 'utf-8',
            outCharset: 'utf-8',
            notice: 0,
            platform: 'yqq.json',
            needNewCode: 1,
            uin: creds?.uin || '0',
            g_tk: gtk,
            g_tk_new_20200303: gtk,
            ...(creds
              ? {
                  qq: creds.uin,
                  authst: creds.musickey,
                  tmeAppID: 'qqmusic',
                  tmeLoginType: creds.loginType,
                }
              : {}),
          };

    const body = { comm, ...modules };

    const res = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(MUSICU_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: 'https://y.qq.com/',
          Origin: 'https://y.qq.com',
          'User-Agent': mode === 'mobile' ? TME_ANDROID_UA : DEFAULT_UA,
          ...(creds ? { Cookie: creds.cookie } : {}),
        },
        body: serializeMusicuJson(body),
      })
    );

    this.handleHttpThrottle(res, 'QQ Music musicu.fcg');
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`QQ Music HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = (await res.json()) as T & { code?: number };
    if (data && typeof data === 'object' && data.code === -100) {
      const retryAfterMs = 30_000;
      ctx.reportRateLimit(retryAfterMs, 'QQ Music rate limit code -100');
      throw new RateLimitError('QQ Music rate limited (code -100)', retryAfterMs, 'qq-music');
    }
    return data;
  }

  private async tmeMusicuCall<T>(
    module: string,
    method: string,
    param: Record<string, unknown>,
    baseComm: Record<string, unknown>,
    extraComm: Record<string, unknown> = {}
  ): Promise<T> {
    const ctx = this.requireCtx();
    const res = await ctx.fetchWithLimit(null, () =>
      fetchWithRetry(MUSICU_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': TME_ANDROID_UA,
          Referer: 'https://y.qq.com/',
          Origin: 'https://y.qq.com',
        },
        body: serializeMusicuJson({
          comm: { ...baseComm, ...extraComm },
          req_0: { module, method, param },
        }),
      })
    );

    this.handleHttpThrottle(res, `QQ Music ${module}.${method}`);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`QQ Music ${module}.${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      code?: number;
      req_0?: { code?: number; data?: T & { errMsg?: string } };
      req_1?: { code?: number; data?: T & { errMsg?: string } };
    };
    const reqRes = json.req_0 ?? json.req_1;
    if ((json.code !== undefined && json.code !== 0) || reqRes?.code !== 0 || !reqRes?.data) {
      const code = reqRes?.code ?? json.code ?? 'unknown';
      const detail = reqRes?.data?.errMsg ? `: ${reqRes.data.errMsg}` : '';
      throw new Error(`QQ Music ${module}.${method} failed (code=${code})${detail}`);
    }
    return reqRes.data;
  }

  private async externalRequest<T>(
    accountId: string | null,
    endpoint: string,
    opts: { method?: 'GET' | 'POST'; params?: Record<string, string | number | undefined>; body?: unknown; cookie?: string } = {}
  ): Promise<T> {
    const ctx = this.requireCtx();
    const base = this.getExternalBaseUrl()!;
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.params ?? {})) {
      if (v !== undefined) search.set(k, String(v));
    }
    const qs = search.toString();
    const url = `${base}${endpoint}${qs ? `?${qs}` : ''}`;

    const res = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(url, {
        method: opts.method ?? 'GET',
        headers: {
          'User-Agent': DEFAULT_UA,
          ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
          ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        },
        ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      })
    );

    this.handleHttpThrottle(res, 'External QQMusicApi');
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`External QQMusicApi HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  async startQrLogin(): Promise<QrStartResult> {
    this.requireCtx();
    this.pruneQrSessions();

    const deviceId = crypto.randomUUID().replace(/-/g, '');
    const tmeComm: Record<string, unknown> = {
      ct: 11,
      cv: TME_ANDROID_VERSION,
      v: TME_ANDROID_VERSION,
      chid: '10003505',
      tmeAppID: 'qqmusic',
      tmeLoginType: 2,
      qq: '0',
      authst: '',
      uid: '',
      sid: '',
      OpenUDID: deviceId,
      OpenUDID2: deviceId,
      udid: deviceId,
    };

    const sessionData = await this.tmeMusicuCall<{
      session?: { uid?: string; sid?: string };
    }>('music.getSession.session', 'GetSession', { uid: '', vkey: 0, caller: 0 }, tmeComm);
    const uid = String(sessionData.session?.uid ?? '').trim();
    const sid = String(sessionData.session?.sid ?? '').trim();
    if (!uid || !sid) {
      throw new Error('QQ Music GetSession did not return uid/sid');
    }
    tmeComm.uid = uid;
    tmeComm.sid = sid;

    const data = await this.tmeMusicuCall<{
      errMsg?: string;
      qrcode?: string;
      qrcodeID?: string;
      expiresIn?: number;
    }>(
      'music.login.LoginServer',
      'CreateQRCode',
      { tmeAppID: 'qqmusic', ct: 11, cv: TME_ANDROID_VERSION },
      tmeComm,
      { ct: 23, cv: 0 }
    );

    if (!data?.qrcode || !data?.qrcodeID) {
      throw new Error(`Failed to create QQ Music QR code: ${data?.errMsg ?? 'Missing QR data'}`);
    }

    const ttlMs = Math.min(
      Math.max((Number(data.expiresIn ?? 600) || 600) * 1000, 60_000),
      QR_SESSION_TTL_MS
    );

    const key = crypto.randomUUID();
    const session: UniversalQrSession = {
      qrcodeID: data.qrcodeID,
      tmeComm,
      status: 'waiting',
      message: 'Waiting for scan',
      expiresAt: Date.now() + ttlMs,
      ws: null,
      pingTimer: null,
      closed: false,
    };

    this.qrSessions.set(key, session);

    try {
      await this.connectQrMqtt(session);
    } catch (err) {
      this.cleanupQrSession(session);
      this.qrSessions.delete(key);
      throw err;
    }

    return {
      key,
      qrUrl: data.qrcode,
      qrImageDataUrl: data.qrcode,
    };
  }

  private async connectQrMqtt(
    session: UniversalQrSession,
    wsUrl = MQTT_WS_URL,
    redirectsLeft = 3
  ): Promise<void> {
    const topic = `management.qrcode_login/${session.qrcodeID}`;

    const redirectRef = await new Promise<string | null>((resolve, reject) => {
      if (session.closed) {
        reject(new Error('QR session closed'));
        return;
      }

      const ws = this.webSocketFactory(wsUrl, ['mqtt']);
      ws.binaryType = 'arraybuffer';
      session.ws = ws;

      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timed out connecting to QQ Music QR login push server'));
        }
      }, 8000);

      const finish = (err: Error | null, redirect?: string | null) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          if (err) reject(err);
          else resolve(redirect ?? null);
        }
      };

      ws.addEventListener('open', () => {
        if (session.closed) return;
        const clientId = `${Date.now()}${1000 + Math.floor(Math.random() * 9000)}`;
        const connectPkt = encodeMqttConnect({
          clientId,
          keepAlive: 45,
          authMethod: 'pass',
          userProperties: {
            tmeAppID: 'qqmusic',
            business: 'management',
            hashTag: session.qrcodeID,
            clientTag: 'management.user',
            userID: session.qrcodeID,
          },
        });
        ws.send(connectPkt);
      });

      ws.addEventListener('message', (event: MessageEvent) => {
        if (session.closed) return;
        const rawData = event.data;
        const buf =
          rawData instanceof ArrayBuffer
            ? Buffer.from(rawData)
            : ArrayBuffer.isView(rawData)
              ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength)
              : Buffer.from(String(rawData));

        let pkt;
        try {
          pkt = parseMqttPacket(buf);
        } catch {
          return;
        }

        if (pkt.type === 'connack') {
          if (pkt.reasonCode === 0) {
            const subPkt = encodeMqttSubscribe(1, topic, {
              authorization: 'tmelogin',
              pubsub: 'unicast',
            });
            ws.send(subPkt);
          } else if ((pkt.reasonCode === 156 || pkt.reasonCode === 157) && pkt.serverReference) {
            finish(null, pkt.serverReference);
            try {
              ws.close();
            } catch {
              // ignore
            }
          } else {
            finish(new Error(`QQ Music MQTT CONNACK rejected (reason=${pkt.reasonCode})`));
          }
          return;
        }

        if (pkt.type === 'suback') {
          const code = pkt.reasonCodes[0] ?? 0;
          if (code >= 0x80) {
            finish(new Error(`QQ Music MQTT SUBSCRIBE failed (reason=${code})`));
            return;
          }
          session.pingTimer = setInterval(() => {
            if (!session.closed && session.ws && session.ws.readyState === 1) {
              try {
                session.ws.send(encodeMqttPingReq());
              } catch {
                // ignore ping errors
              }
            }
          }, 30_000);
          finish(null, null);
          return;
        }

        if (pkt.type === 'publish') {
          if (pkt.qos === 1 && pkt.packetId !== undefined) {
            try {
              ws.send(encodeMqttPubAck(pkt.packetId));
            } catch {
              // ignore
            }
          }
          void this.handleQrMqttPublish(session, pkt.userProperties, pkt.payload);
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          finish(new Error('QQ Music QR WebSocket connection error'));
        }
      });

      ws.addEventListener('close', () => {
        if (!settled && !session.closed) {
          finish(new Error('QQ Music QR WebSocket closed before handshake completed'));
        }
      });
    });

    if (redirectRef) {
      if (redirectsLeft <= 0) {
        throw new Error('Too many QQ Music MQTT server redirects');
      }
      await this.connectQrMqtt(session, `${MQTT_WS_URL}/${redirectRef}`, redirectsLeft - 1);
    }
  }

  private async handleQrMqttPublish(
    session: UniversalQrSession,
    userProperties: Record<string, string>,
    payloadBuf: Buffer
  ): Promise<void> {
    if (session.closed) return;
    const msgType = userProperties.type;

    let payload: {
      expiresIn?: number;
      appName?: string;
      cookies?: Record<string, unknown>;
    } = {};
    try {
      payload = JSON.parse(payloadBuf.toString('utf8')) as typeof payload;
    } catch {
      return;
    }

    if (msgType === 'scanned') {
      session.status = 'scanned';
      session.message = payload.appName
        ? `Scanned with ${payload.appName} — confirm login on your phone`
        : 'Scanned — confirm login on phone';
      if (typeof payload.expiresIn === 'number' && payload.expiresIn > 0) {
        session.expiresAt = Date.now() + Math.min(payload.expiresIn * 1000, QR_SESSION_TTL_MS);
      }
      return;
    }

    if (msgType === 'canceled') {
      session.status = 'expired';
      session.message = 'Login canceled on mobile device';
      this.cleanupQrSession(session);
      return;
    }

    if (msgType === 'timeout') {
      session.status = 'expired';
      session.message = 'QR code timed out';
      this.cleanupQrSession(session);
      return;
    }

    if (msgType === 'loginFailed') {
      session.status = 'expired';
      session.message = 'QR login failed — please regenerate QR code';
      this.cleanupQrSession(session);
      return;
    }

    if (msgType === 'cookies' && payload.cookies) {
      try {
        const cookieHeader = cookiesObjectToHeader(payload.cookies);
        const tempCreds = parseQQCookie(cookieHeader);
        const loginData = await this.tmeMusicuCall<{
          musicid?: number | string;
          str_musicid?: string;
          musickey?: string;
          qm_keyst?: string;
          loginType?: number;
          nick?: string;
          logo?: string;
          encryptUin?: string;
          openid?: string;
          refresh_key?: string;
          refresh_token?: string;
          errMsg?: string;
        }>(
          'music.login.LoginServer',
          'Login',
          {
            musicid: int64JsonValue(tempCreds.uin),
            qrCodeID: session.qrcodeID,
            token: tempCreds.musickey,
          },
          session.tmeComm,
          { tmeLoginType: 6 }
        );

        const formalMusickey = String(loginData.musickey || loginData.qm_keyst || '').trim();
        const formalUin = String(loginData.str_musicid || '').trim() || tempCreds.uin;
        if (!formalMusickey || !formalUin) {
          throw new Error('QQ Music QR login exchange did not return a valid musickey');
        }

        const loginType = formalMusickey.startsWith('W_X')
          ? 1
          : Number(loginData.loginType) === 1
            ? 1
            : 2;
        const euin = String(loginData.encryptUin || tempCreds.euin || '').trim() || undefined;
        const openid = String(loginData.openid || '').trim() || undefined;
        const refreshKey = String(loginData.refresh_key || '').trim() || undefined;
        const refreshToken = String(loginData.refresh_token || '').trim() || undefined;

        const cookieParts = [
          `uin=${formalUin}`,
          `qqmusic_uin=${formalUin}`,
          `qqmusic_key=${formalMusickey}`,
          `qm_keyst=${formalMusickey}`,
          `tmeLoginType=${loginType}`,
        ];
        if (loginType === 1) {
          cookieParts.push(`wxuin=${formalUin}`, 'login_type=2');
        }
        if (euin) cookieParts.push(`euin=${euin}`);
        if (openid) {
          cookieParts.push(`openid=${openid}`);
          if (loginType === 1) cookieParts.push(`wxopenid=${openid}`);
        }
        if (refreshKey) cookieParts.push(`refresh_key=${refreshKey}`);
        if (refreshToken) cookieParts.push(`refresh_token=${refreshToken}`);

        const formalCreds: QQCreds = {
          uin: formalUin,
          musickey: formalMusickey,
          ...(euin ? { euin } : {}),
          loginType,
          cookie: cookieParts.join('; '),
          ...(refreshKey ? { refreshKey } : {}),
          ...(refreshToken ? { refreshToken } : {}),
          ...(openid ? { openid } : {}),
        };

        const genericName = `QQ User ${formalUin}`;
        let profile: AccountProfile;
        try {
          profile = await this.fetchProfile(null, formalCreds);
          if (loginData.nick && (!profile.displayName || profile.displayName === genericName)) {
            profile.displayName = loginData.nick;
          }
          if (loginData.logo && !profile.avatarUrl) {
            profile.avatarUrl = loginData.logo;
          }
        } catch (profileErr) {
          this.requireCtx().logger.warn(
            'QQ Music formal QR login profile check failed; falling back to login payload',
            { err: profileErr instanceof Error ? profileErr.message : String(profileErr) }
          );
          profile = {
            externalUserId: formalUin,
            displayName: loginData.nick || genericName,
            ...(loginData.logo ? { avatarUrl: loginData.logo } : {}),
          };
        }

        session.profile = profile;
        session.credentials = formalCreds as unknown as Record<string, unknown>;
        session.status = 'authorized';
        session.message = 'Authorized';
      } catch (err) {
        session.status = 'expired';
        session.message = err instanceof Error ? err.message : String(err);
      } finally {
        this.cleanupQrSession(session);
      }
    }
  }

  async pollQrLogin(key: string): Promise<QrPollResult> {
    const session = this.qrSessions.get(key);
    if (!session || Date.now() > session.expiresAt) {
      if (session) {
        this.cleanupQrSession(session);
        this.qrSessions.delete(key);
      }
      return { status: 'expired', message: 'QR code expired' };
    }

    if (session.status === 'authorized' && session.profile && session.credentials) {
      const { profile, credentials } = session;
      this.cleanupQrSession(session);
      this.qrSessions.delete(key);
      return {
        status: 'authorized',
        profile,
        credentials,
      };
    }

    if (session.status === 'expired') {
      const msg = session.message ?? 'QR code expired';
      this.cleanupQrSession(session);
      this.qrSessions.delete(key);
      return { status: 'expired', message: msg };
    }

    return {
      status: session.status,
      message: session.message,
    };
  }

  async validateCookie(cookieInput: string): Promise<CookieValidationResult> {
    const creds = parseQQCookie(cookieInput);
    const profile = await this.fetchProfile(null, creds);
    return {
      profile,
      credentials: creds as unknown as Record<string, unknown>,
    };
  }

  private async fetchProfile(accountId: string | null, creds: QQCreds): Promise<AccountProfile> {
    const external = this.getExternalBaseUrl();
    if (external) {
      const res = await this.externalRequest<{
        result?: number;
        data?: {
          creator?: { nick?: string; headpic?: string; uin?: string | number };
        };
      }>(accountId, '/user/detail', {
        params: { id: creds.uin },
        cookie: creds.cookie,
      });
      const creator = res.data?.creator;
      if ((res.result && res.result !== 100) || !creator) {
        throw new Error('QQ Music session invalid or expired (external API)');
      }
      return {
        externalUserId: String(creator.uin ?? creds.uin),
        displayName: creator.nick || `QQ User ${creds.uin}`,
        avatarUrl: creator.headpic,
      };
    }

    const ctx = this.requireCtx();
    const params = new URLSearchParams({
      cid: '205360838',
      reqfrom: '1',
      reqtype: '0',
      loginUin: creds.uin,
      hostUin: '0',
      userid: creds.euin || creds.uin,
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      g_tk: String(calcGtk(creds.musickey)),
    });

    let homepageCode: number | undefined;
    const res = await ctx.fetchWithLimit(accountId, () =>
      fetchWithRetry(`${PROFILE_URL}?${params.toString()}`, {
        method: 'GET',
        headers: {
          Referer: 'https://y.qq.com/',
          Origin: 'https://y.qq.com',
          'User-Agent': DEFAULT_UA,
          Cookie: creds.cookie,
        },
      })
    );

    this.handleHttpThrottle(res, 'QQ Music profile');
    if (res.ok) {
      const json = (await res.json()) as {
        code?: number;
        data?: {
          creator?: {
            nick?: string;
            headpic?: string;
            uin?: string | number;
            encrypt_uin?: string;
          };
        };
      };
      homepageCode = json.code;
      const creator = json.data?.creator;
      if (
        (json.code === undefined || json.code === 0) &&
        creator &&
        (creator.nick || creator.uin || creator.encrypt_uin)
      ) {
        return {
          externalUserId: String(creator.uin || creds.uin),
          displayName: creator.nick || `QQ User ${creds.uin}`,
          avatarUrl: creator.headpic || undefined,
        };
      }
    }

    // Fallback: verify directly via musicu.fcg (works for WeChat wxuin / W_X_ and mobile QR sessions)
    type ProfileRpcResponse = {
      req_0?: {
        code?: number;
        data?: {
          nick?: string;
          nickname?: string;
          str_nick?: string;
          headpic?: string;
          logo?: string;
          headurl?: string;
          avatar?: string;
          userInfo?: { nick?: string; headpic?: string };
        };
      };
      req_1?: {
        code?: number;
        data?: {
          v_playlist?: unknown[];
        };
      };
    };
    const profileModules = {
      req_0: {
        module: 'music.UserInfo.userInfoServer',
        method: 'GetLoginUserInfo',
        param: {},
      },
      req_1: {
        module: 'music.musicasset.PlaylistBaseRead',
        method: 'GetPlaylistByUin',
        param: { uin: int64JsonValue(creds.uin) },
      },
    };
    let rpcRes = await this.musicuRequest<ProfileRpcResponse>(accountId, profileModules, creds, 'web');

    if (
      rpcRes.req_0?.code !== 0 &&
      rpcRes.req_1?.code !== 0 &&
      (rpcRes.req_0?.code === 1000 ||
        rpcRes.req_0?.code === 400001 ||
        rpcRes.req_1?.code === 1000 ||
        rpcRes.req_1?.code === 400001)
    ) {
      rpcRes = await this.musicuRequest<ProfileRpcResponse>(accountId, profileModules, creds, 'mobile');
    }

    const userInfoOk = rpcRes.req_0?.code === 0;
    const playlistsOk = rpcRes.req_1?.code === 0;
    if (userInfoOk || playlistsOk) {
      const u = rpcRes.req_0?.data;
      const nick = u?.nickname || u?.nick || u?.str_nick || u?.userInfo?.nick;
      const avatar = u?.headpic || u?.logo || u?.headurl || u?.avatar || u?.userInfo?.headpic;
      return {
        externalUserId: creds.uin,
        displayName: nick || `QQ User ${creds.uin}`,
        ...(avatar ? { avatarUrl: avatar } : {}),
      };
    }

    const code = rpcRes.req_0?.code ?? rpcRes.req_1?.code ?? homepageCode ?? 1000;
    throw new Error(`QQ Music cookie expired or unauthorized (code=${code})`);
  }

  async verifyAccount(acct: PluginAccountContext): Promise<AccountProfile> {
    return this.fetchProfile(acct.accountId, this.credsFromAcct(acct));
  }

  private async fetchRawPlaylists(acct: PluginAccountContext): Promise<QQPlaylistMeta[]> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const list: QQPlaylistMeta[] = [];
    const seenTids = new Set<string>();

    if (external) {
      const res = await this.externalRequest<{
        data?: {
          list?: Array<{
            tid?: number | string;
            dissid?: number | string;
            dirid?: number | string;
            diss_name?: string;
            name?: string;
            song_cnt?: number;
            diss_cover?: string;
          }>;
        };
      }>(acct.accountId, '/user/songlist', {
        params: { id: creds.uin },
        cookie: creds.cookie,
      });

      for (const pl of res.data?.list ?? []) {
        const tid = String(pl.tid ?? pl.dissid ?? '');
        const dirId = String(pl.dirid ?? '');
        if (!tid) continue;
        const isLiked = dirId === LIKED_DIR_ID;
        seenTids.add(tid);
        list.push({
          tid,
          dirId: dirId || tid,
          name: pl.diss_name ?? pl.name ?? (isLiked ? '我喜欢' : 'Playlist'),
          trackCount: Number(pl.song_cnt ?? 0),
          isLikedPlaylist: isLiked,
          coverUrl: pl.diss_cover || undefined,
        });
      }
      this.cachePlaylistMeta(acct.accountId, list);
      return list;
    }

    // Primary: fcg_get_profile_homepage.fcg returns both mymusic (Liked Songs) & mydiss (Created Playlists)
    const ctx = this.requireCtx();
    const params = new URLSearchParams({
      cid: '205360838',
      reqfrom: '1',
      reqtype: '0',
      loginUin: creds.uin,
      hostUin: '0',
      userid: creds.euin || creds.uin,
      format: 'json',
      inCharset: 'utf8',
      outCharset: 'utf-8',
      g_tk: String(calcGtk(creds.musickey)),
    });

    let homepageAuthCode: number | undefined;
    const profileRes = await ctx.fetchWithLimit(acct.accountId, () =>
      fetchWithRetry(`${PROFILE_URL}?${params.toString()}`, {
        method: 'GET',
        headers: {
          Referer: 'https://y.qq.com/',
          Origin: 'https://y.qq.com',
          'User-Agent': DEFAULT_UA,
          Cookie: creds.cookie,
        },
      })
    );
    this.handleHttpThrottle(profileRes, 'QQ Music playlists');

    if (profileRes.ok) {
      const json = (await profileRes.json()) as {
        code?: number;
        data?: {
          mymusic?: Array<{
            id?: number | string;
            dirid?: number | string;
            title?: string;
            subtitle?: string;
            num0?: number;
            picurl?: string;
          }>;
          mydiss?: {
            list?: Array<{
              dissid?: number | string;
              dirid?: number | string;
              title?: string;
              subtitle?: string;
              picurl?: string;
            }>;
          };
        };
      };

      if (json.code === 1000 || json.code === 400001) {
        homepageAuthCode = json.code;
      } else {
        for (const item of json.data?.mymusic ?? []) {
          const dirId = String(item.dirid ?? LIKED_DIR_ID);
          const tid = String(item.id ?? '');
          const isLiked = dirId === LIKED_DIR_ID || item.title === '我喜欢';
          if (!isLiked || !tid) continue;
          seenTids.add(tid);
          const subMatch = /(\d+)/.exec(item.subtitle ?? '');
          const count = Number(item.num0 ?? (subMatch ? subMatch[1] : 0));
          list.push({
            tid,
            dirId: LIKED_DIR_ID,
            name: item.title || '我喜欢',
            trackCount: Number.isFinite(count) ? count : 0,
            isLikedPlaylist: true,
            coverUrl: item.picurl || undefined,
          });
        }

        for (const pl of json.data?.mydiss?.list ?? []) {
          const tid = String(pl.dissid ?? '');
          const dirId = String(pl.dirid ?? '');
          if (!tid || seenTids.has(tid)) continue;
          seenTids.add(tid);
          const subMatch = /(\d+)/.exec(pl.subtitle ?? '');
          const count = subMatch ? Number(subMatch[1]) : 0;
          list.push({
            tid,
            dirId: dirId || tid,
            name: pl.title || `Playlist ${tid}`,
            trackCount: Number.isFinite(count) ? count : 0,
            isLikedPlaylist: dirId === LIKED_DIR_ID,
            coverUrl: pl.picurl || undefined,
          });
        }
      }
    }

    // Secondary / Fallback: music.musicasset.PlaylistBaseRead.GetPlaylistByUin provides exact dirId + tid
    type PlaylistByUinRpc = {
      req_0?: {
        code?: number;
        data?: {
          v_playlist?: Array<{
            tid?: number | string;
            dirId?: number | string;
            dirName?: string;
            songNum?: number;
            picUrl?: string;
            modifyTime?: number;
          }>;
        };
      };
    };
    let rpcCode: number | undefined;
    try {
      const playlistModule = {
        req_0: {
          module: 'music.musicasset.PlaylistBaseRead',
          method: 'GetPlaylistByUin',
          param: { uin: int64JsonValue(creds.uin) },
        },
      };
      let rpcRes = await this.musicuRequest<PlaylistByUinRpc>(acct.accountId, playlistModule, creds, 'web');
      if (rpcRes.req_0?.code === 1000 || rpcRes.req_0?.code === 400001) {
        rpcRes = await this.musicuRequest<PlaylistByUinRpc>(acct.accountId, playlistModule, creds, 'mobile');
      }

      rpcCode = rpcRes.req_0?.code;
      for (const pl of rpcRes.req_0?.data?.v_playlist ?? []) {
        const tid = String(pl.tid ?? '');
        const dirId = String(pl.dirId ?? '');
        if (!tid) continue;
        const existing = list.find((x) => x.tid === tid || (dirId && x.dirId === dirId));
        if (existing) {
          if (dirId) existing.dirId = dirId;
          if (pl.songNum !== undefined) existing.trackCount = Number(pl.songNum);
          if (pl.modifyTime !== undefined) {
            existing.fingerprint = `${pl.modifyTime}:${existing.trackCount}`;
          }
          continue;
        }
        seenTids.add(tid);
        list.push({
          tid,
          dirId: dirId || tid,
          name: pl.dirName || `Playlist ${tid}`,
          trackCount: Number(pl.songNum ?? 0),
          isLikedPlaylist: dirId === LIKED_DIR_ID,
          coverUrl: pl.picUrl || undefined,
          fingerprint: pl.modifyTime ? `${pl.modifyTime}:${pl.songNum ?? 0}` : undefined,
        });
      }
    } catch {
      // Non-fatal if homepage already yielded playlists
    }

    const rpcAuthOk = rpcCode === 0;
    if (!rpcAuthOk && list.length === 0 && (homepageAuthCode || (rpcCode !== undefined && rpcCode !== 0))) {
      throw new Error(
        `QQ Music cookie expired or unauthorized (code=${rpcCode ?? homepageAuthCode})`
      );
    }

    this.cachePlaylistMeta(acct.accountId, list);
    return list;
  }

  private cachePlaylistMeta(accountId: string, metas: QQPlaylistMeta[]): void {
    const map = new Map<string, QQPlaylistMeta>();
    for (const m of metas) {
      map.set(m.tid, m);
      map.set(`dir:${m.dirId}`, m);
      if (m.isLikedPlaylist) map.set('liked', m);
    }
    this.playlistMetaCache.set(accountId, map);
  }

  private async resolvePlaylistMeta(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<{ tid: string; dirId: string }> {
    const cache = this.playlistMetaCache.get(acct.accountId);
    if (isLiked || playlistId === 'liked') {
      const hit = cache?.get('liked');
      if (hit) return { tid: hit.tid, dirId: hit.dirId };
      const fresh = await this.fetchRawPlaylists(acct);
      const liked = fresh.find((p) => p.isLikedPlaylist);
      if (!liked) {
        throw new Error('Could not locate QQ Music Liked Songs playlist');
      }
      return { tid: liked.tid, dirId: liked.dirId };
    }

    if (playlistId.includes(':')) {
      const [tid, dirId] = playlistId.split(':');
      if (tid && dirId) return { tid, dirId };
    }

    const hit = cache?.get(playlistId) ?? cache?.get(`dir:${playlistId}`);
    if (hit) return { tid: hit.tid, dirId: hit.dirId };

    const fresh = await this.fetchRawPlaylists(acct);
    const matched = fresh.find((p) => p.tid === playlistId || p.dirId === playlistId);
    if (matched) return { tid: matched.tid, dirId: matched.dirId };

    return { tid: playlistId, dirId: playlistId };
  }

  async listPlaylists(acct: PluginAccountContext): Promise<Playlist[]> {
    const raw = await this.fetchRawPlaylists(acct);
    return raw.map((p) => ({
      externalId: p.isLikedPlaylist ? 'liked' : p.tid,
      platform: 'qq-music',
      name: p.name,
      trackCount: p.trackCount,
      isLikedPlaylist: p.isLikedPlaylist,
      ...(p.coverUrl ? { coverUrl: p.coverUrl } : {}),
      ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
    }));
  }

  private async fetchDissPage(
    acct: PluginAccountContext,
    tid: string,
    songBegin: number,
    songNum: number
  ): Promise<{
    total: number;
    ctime: number;
    mtime: number;
    songs: QQSongRaw[];
  }> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();

    if (external) {
      const res = await this.externalRequest<{
        data?: {
          songnum?: number;
          total_song_num?: number;
          ctime?: number;
          mtime?: number;
          songlist?: QQSongRaw[];
        };
      }>(acct.accountId, '/songlist', {
        params: { id: tid },
        cookie: creds.cookie,
      });
      const songs = res.data?.songlist ?? [];
      return {
        total: Number(res.data?.total_song_num ?? res.data?.songnum ?? songs.length),
        ctime: Number(res.data?.ctime ?? 0),
        mtime: Number(res.data?.mtime ?? 0),
        songs: songs.slice(songBegin, songBegin + songNum),
      };
    }

    const res = await this.musicuRequest<{
      req_0?: {
        code?: number;
        data?: {
          code?: number;
          dirinfo?: { songnum?: number; ctime?: number; mtime?: number };
          total_song_num?: number;
          songlist?: QQSongRaw[];
        };
      };
    }>(
      acct.accountId,
      {
        req_0: {
          module: 'music.srfDissInfo.aiDissInfo',
          method: 'uniform_get_Dissinfo',
          param: {
            disstid: Number(tid),
            song_begin: songBegin,
            song_num: songNum,
            onlysonglist: 0,
            tag: 1,
            userinfo: 1,
            orderlist: 1,
          },
        },
      },
      creds
    );

    const payload = res.req_0;
    if (!payload || (payload.code !== undefined && payload.code !== 0)) {
      throw new Error(`QQ Music playlist detail failed (code=${payload?.code ?? res.code})`);
    }
    const data = payload.data;
    const songs = data?.songlist ?? [];
    const total = Number(data?.total_song_num ?? data?.dirinfo?.songnum ?? songs.length);
    return {
      total,
      ctime: Number(data?.dirinfo?.ctime ?? 0),
      mtime: Number(data?.dirinfo?.mtime ?? 0),
      songs,
    };
  }

  async getPlaylistFingerprint(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<string> {
    const { tid } = await this.resolvePlaylistMeta(acct, playlistId, isLiked);
    const page = await this.fetchDissPage(acct, tid, 0, 3);
    const headIds = page.songs.slice(0, 3).map((s) => s.id ?? s.songid ?? '').join(',');
    return `${page.total}:${page.ctime}:${page.mtime}:${headIds}`;
  }

  async getPlaylistTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean
  ): Promise<Track[]> {
    const { tid } = await this.resolvePlaylistMeta(acct, playlistId, isLiked);
    const tracks: Track[] = [];
    const pageSize = 100;
    let begin = 0;

    while (true) {
      const page = await this.fetchDissPage(acct, tid, begin, pageSize);
      for (const raw of page.songs) {
        const mapped = mapQQSong(raw, tracks.length);
        if (mapped.externalId) {
          tracks.push(mapped);
        }
      }
      begin += page.songs.length;
      if (page.songs.length === 0 || begin >= page.total || page.songs.length < pageSize) {
        break;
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

    if (external) {
      const res = await this.externalRequest<{
        data?: { list?: QQSongRaw[] };
      }>(acct.accountId, '/search', {
        params: { key: query, pageNo: 1, pageSize: safeLimit, t: 0 },
        cookie: creds.cookie,
      });
      return (res.data?.list ?? []).map((s) => mapQQSong(s)).filter((t) => Boolean(t.externalId));
    }

    const res = await this.musicuRequest<{
      req_0?: {
        code?: number;
        data?: {
          body?: {
            song?: {
              list?: QQSongRaw[];
            };
          };
        };
      };
    }>(
      acct.accountId,
      {
        req_0: {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: {
            query,
            search_type: 0,
            page_num: 1,
            num_per_page: safeLimit,
            remoteplace: 'txt.yqq.song',
            searchid: createSearchId(),
          },
        },
      },
      creds
    );

    if (res.req_0?.code !== undefined && res.req_0.code !== 0) {
      throw new Error(`QQ Music search failed (code=${res.req_0.code})`);
    }
    const list = res.req_0?.data?.body?.song?.list ?? [];
    return list.map((s) => mapQQSong(s)).filter((t) => Boolean(t.externalId));
  }

  private async manipulateTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    method: 'AddSonglist' | 'DelSonglist',
    trackIds: string[]
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();
    const { dirId } = await this.resolvePlaylistMeta(acct, playlistId, isLiked);

    for (let i = 0; i < trackIds.length; i += 50) {
      const chunk = trackIds.slice(i, i + 50);
      if (external) {
        const endpoint = method === 'AddSonglist' ? '/songlist/add' : '/songlist/remove';
        const res = await this.externalRequest<{ result?: number; errMsg?: string }>(
          acct.accountId,
          endpoint,
          {
            method: 'GET',
            params: { dirid: dirId, id: chunk.join(',') },
            cookie: creds.cookie,
          }
        );
        if (res.result && res.result !== 100) {
          throw new Error(`External QQMusicApi ${method} failed: ${res.errMsg ?? res.result}`);
        }
        continue;
      }

      const res = await this.musicuRequest<{
        req_0?: { code?: number; msg?: string };
      }>(
        acct.accountId,
        {
          req_0: {
            module: 'music.musicasset.PlaylistDetailWrite',
            method,
            param: {
              dirId: Number(dirId),
              bFmtUtf8: true,
              v_songInfo: chunk.map((id) => ({
                songType: 0,
                songId: Number(id),
              })),
            },
          },
        },
        creds,
        'mobile'
      );

      const code = res.req_0?.code ?? res.code ?? 0;
      if (code !== 0) {
        throw new Error(
          `QQ Music ${method} failed (code=${code}): ${res.req_0?.msg ?? 'Unknown error'}`
        );
      }
    }
  }

  async addTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    await this.manipulateTracks(acct, playlistId, isLiked, 'AddSonglist', trackIds);
  }

  async removeTracks(
    acct: PluginAccountContext,
    playlistId: string,
    isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    await this.manipulateTracks(acct, playlistId, isLiked, 'DelSonglist', trackIds);
  }

  async createPlaylist(
    acct: PluginAccountContext,
    name: string,
    description = ''
  ): Promise<Playlist> {
    const creds = this.credsFromAcct(acct);
    const external = this.getExternalBaseUrl();

    if (external) {
      const res = await this.externalRequest<{
        data?: { dirid?: number | string; tid?: number | string };
      }>(acct.accountId, '/songlist/create', {
        params: { name },
        cookie: creds.cookie,
      });
      const tid = String(res.data?.tid ?? res.data?.dirid ?? '');
      if (!tid) throw new Error('External QQMusicApi createPlaylist did not return an ID');
      return {
        externalId: tid,
        platform: 'qq-music',
        name,
        description,
        trackCount: 0,
        isLikedPlaylist: false,
      };
    }

    const res = await this.musicuRequest<{
      req_0?: {
        code?: number;
        msg?: string;
        data?: { dirId?: number | string; tid?: number | string };
      };
    }>(
      acct.accountId,
      {
        req_0: {
          module: 'music.musicasset.PlaylistBaseWrite',
          method: 'AddPlaylist',
          param: {
            dirName: name,
            dirDesc: description,
            dirShow: 1,
          },
        },
      },
      creds,
      'mobile'
    );

    const code = res.req_0?.code ?? res.code ?? 0;
    const tid = String(res.req_0?.data?.tid ?? res.req_0?.data?.dirId ?? '');
    const dirId = String(res.req_0?.data?.dirId ?? tid);
    if (code !== 0 || !tid) {
      throw new Error(
        `QQ Music createPlaylist failed (code=${code}): ${res.req_0?.msg ?? 'Missing playlist ID'}`
      );
    }

    const existing = this.playlistMetaCache.get(acct.accountId) ?? new Map<string, QQPlaylistMeta>();
    const meta: QQPlaylistMeta = {
      tid,
      dirId,
      name,
      trackCount: 0,
      isLikedPlaylist: false,
    };
    existing.set(tid, meta);
    existing.set(`dir:${dirId}`, meta);
    this.playlistMetaCache.set(acct.accountId, existing);

    return {
      externalId: tid,
      platform: 'qq-music',
      name,
      description,
      trackCount: 0,
      isLikedPlaylist: false,
    };
  }
}

export function createQQMusicPlugin(options?: QQMusicPluginOptions): MusicPlatformPlugin {
  return new QQMusicPlugin(options);
}
