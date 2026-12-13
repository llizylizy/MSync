import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fetchWithRetry, formatErrorDetails, type MusicPlatformPlugin } from '@msync/shared';
import { createNeteasePlugin, eapiEncrypt, weapiEncrypt } from '@msync/plugin-netease';
import {
  calcGtk,
  cookiesObjectToHeader,
  createQQMusicPlugin,
  encodeMqttConnect,
  encodeMqttSubscribe,
  hash33,
  int64JsonValue,
  parseMqttPacket,
  parsePtuiCB,
  parseQQCookie,
  serializeMusicuJson,
} from '@msync/plugin-qq-music';
import { createYouTubeMusicPlugin } from '@msync/plugin-youtube-music';
import { buildApp } from '../src/app.js';
import { Vault, hashPassword, verifyPassword } from '../src/crypto/vault.js';
import { openDatabase } from '../src/db/database.js';
import { EventBus } from '../src/events/bus.js';
import { NotificationManager } from '../src/notifications/registry.js';
import { PluginDisabledError, PluginManager } from '../src/plugins/manager.js';
import { RateLimiter } from '../src/rate-limit/limiter.js';

test('Vault encrypts/decrypts JSON and verifies scrypt passwords', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-vault-'));
  try {
    const vault = Vault.fromDataDir(tmpDir);
    const secret = { accessToken: 'tok_123', refreshToken: 'ref_456' };
    const encrypted = vault.encryptJson(secret);
    assert.notEqual(encrypted, JSON.stringify(secret));
    assert.deepEqual(vault.decryptJson(encrypted, {}), secret);

    const hash = hashPassword('super-secret-pass');
    assert.equal(verifyPassword('super-secret-pass', hash), true);
    assert.equal(verifyPassword('wrong-pass', hash), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RateLimiter enforces concurrency, min delay, and 429 cooldown', async () => {
  const limiter = new RateLimiter('spotify', {
    requestsPerMinute: 600,
    maxConcurrency: 1,
    minDelayMs: 40,
    jitterMs: 0,
  });

  let active = 0;
  let maxObserved = 0;
  const timestamps: number[] = [];

  await Promise.all(
    [1, 2, 3].map(() =>
      limiter.execute(null, async () => {
        active += 1;
        maxObserved = Math.max(maxObserved, active);
        timestamps.push(Date.now());
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      })
    )
  );

  assert.equal(maxObserved, 1);
  assert.ok(timestamps[1]! - timestamps[0]! >= 30);
  assert.ok(timestamps[2]! - timestamps[1]! >= 30);

  limiter.reportRateLimit(2500, 'test 429');
  const stats = limiter.getStats();
  assert.equal(stats.rateLimitedCount, 1);
  assert.ok(stats.pausedUntil !== null);
  limiter.dispose();
});

test('Netease WEAPI crypto produces valid base64 params and 256-char hex encSecKey', () => {
  const encrypted = weapiEncrypt({ uid: 12345, limit: 10, csrf_token: '' });
  assert.ok(encrypted.params.length > 20);
  assert.equal(encrypted.encSecKey.length, 256);
  assert.match(encrypted.encSecKey, /^[0-9a-f]{256}$/);
});

function decryptEapiParams(hexParams: string): string {
  const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
  return Buffer.concat([decipher.update(Buffer.from(hexParams, 'hex')), decipher.final()]).toString('utf8');
}

test('Netease EAPI crypto encrypts api path, JSON payload, and MD5 digest with AES-128-ECB', () => {
  const encrypted = eapiEncrypt('/api/login/qrcode/unikey', { type: 3 });
  assert.match(encrypted.params, /^[0-9A-F]+$/);
  const plain = decryptEapiParams(encrypted.params);
  const expectedDigest = crypto
    .createHash('md5')
    .update('nobody/api/login/qrcode/unikeyuse{"type":3}md5forencrypt')
    .digest('hex');
  assert.equal(plain, `/api/login/qrcode/unikey-36cd479b6b5-{"type":3}-36cd479b6b5-${expectedDigest}`);
});

test('NeteasePlugin QR login uses EAPI type=3 and reuses deviceId/NMTID across start and poll', async () => {
  const plugin = createNeteasePlugin();
  await plugin.init({
    config: {},
    fetchWithLimit: async (_accountId, fn) => fn(),
    reportRateLimit: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; cookie: string; path: string; body: Record<string, unknown> }> = [];
  let step = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    step += 1;
    const url = String(input);
    const headers = new Headers(init?.headers);
    const cookie = headers.get('cookie') ?? '';
    const form = new URLSearchParams(String(init?.body ?? ''));
    const plain = decryptEapiParams(form.get('params') ?? '');
    const [apiPath, jsonStr] = plain.split('-36cd479b6b5-');
    const parsed = JSON.parse(jsonStr ?? '{}') as Record<string, unknown>;
    calls.push({ url, cookie, path: apiPath ?? '', body: parsed });

    if (step === 1) {
      return new Response(JSON.stringify({ code: 200, unikey: 'test-key-123' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'NMTID=mock-nmtid; Path=/',
        },
      });
    }
    if (step === 2) {
      return new Response(JSON.stringify({ code: 801, message: '等待扫码' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ code: -462, message: 'risk' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const start = await plugin.startQrLogin!();
    assert.equal(start.key, 'test-key-123');
    assert.equal(start.qrUrl, 'https://music.163.com/login?codekey=test-key-123');

    const poll1 = await plugin.pollQrLogin!('test-key-123');
    assert.equal(poll1.status, 'waiting');

    await assert.rejects(() => plugin.pollQrLogin!('test-key-123'), /-462/);

    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, 'https://interface.music.163.com/eapi/login/qrcode/unikey');
    assert.equal(calls[0]!.path, '/api/login/qrcode/unikey');
    assert.equal(calls[0]!.body.type, 3);
    const header0 = JSON.parse(String(calls[0]!.body.header)) as { deviceId?: string };
    assert.ok(header0.deviceId && header0.deviceId.length === 32);

    assert.equal(calls[1]!.url, 'https://interface.music.163.com/eapi/login/qrcode/client/login');
    assert.equal(calls[1]!.path, '/api/login/qrcode/client/login');
    assert.equal(calls[1]!.body.key, 'test-key-123');
    assert.equal(calls[1]!.body.type, 3);
    const header1 = JSON.parse(String(calls[1]!.body.header)) as { deviceId?: string };
    assert.equal(header1.deviceId, header0.deviceId);
    assert.match(calls[1]!.cookie, /NMTID=mock-nmtid/);
  } finally {
    globalThis.fetch = origFetch;
    await plugin.dispose();
  }
});

test('PluginManager keeps plugins disabled by default and blocks access until enabled', async () => {
  const db = openDatabase(':memory:');
  const vault = new Vault(crypto.randomBytes(32));
  const eventBus = new EventBus();
  const notifications = new NotificationManager(db, vault);
  const pm = new PluginManager(db, vault, eventBus, notifications);

  pm.register(createNeteasePlugin());
  pm.register(createQQMusicPlugin());
  pm.register(createYouTubeMusicPlugin());
  await pm.initEnabledFromDb();

  assert.equal(pm.isEnabled('netease'), false);
  assert.equal(pm.isEnabled('qq-music'), false);
  assert.throws(() => pm.getEnabledPlugin('netease'), PluginDisabledError);
  assert.throws(() => pm.getEnabledPlugin('qq-music'), PluginDisabledError);

  await pm.enablePlugin('netease');
  await pm.enablePlugin('qq-music');
  assert.equal(pm.isEnabled('netease'), true);
  assert.equal(pm.isEnabled('qq-music'), true);
  assert.equal(pm.getEnabledPlugin('netease').manifest.id, 'netease');
  assert.equal(pm.getEnabledPlugin('qq-music').manifest.id, 'qq-music');

  // Non-ready stub plugin cannot be enabled
  await assert.rejects(() => pm.enablePlugin('youtube-music'));

  await pm.disablePlugin('netease');
  assert.equal(pm.isEnabled('netease'), false);
  assert.throws(() => pm.getEnabledPlugin('netease'), PluginDisabledError);

  await pm.disposeAll();
  db.close();
});

test('Spotify OAuth routes normalize localhost redirect URI, serve callback HTML, and report status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-spotify-oauth-'));
  let exchangedRedirectUri = '';

  const spotifyStub: MusicPlatformPlugin = {
    manifest: {
      id: 'spotify',
      name: 'Spotify',
      version: '1.0.0',
      description: 'Spotify stub',
      ready: true,
      authMethods: ['oauth'],
      defaultRateLimit: { requestsPerMinute: 30, maxConcurrency: 1, minDelayMs: 0, jitterMs: 0 },
      configSchema: [],
    },
    async init() {},
    async dispose() {},
    getOAuthUrl(state, redirectUri) {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: 'test-client',
        redirect_uri: redirectUri,
        state,
      });
      return `https://accounts.spotify.com/authorize?${params.toString()}`;
    },
    async exchangeOAuthCode(_code, redirectUri) {
      exchangedRedirectUri = redirectUri;
      return {
        profile: {
          externalUserId: 'sp_user_1',
          displayName: 'Test <Spotify>',
        },
        credentials: {
          accessToken: 'acc_1',
          refreshToken: 'ref_1',
          expiresAt: Date.now() + 3600_000,
        },
      };
    },
    async verifyAccount() {
      return { externalUserId: 'sp_user_1', displayName: 'Test <Spotify>' };
    },
    async listPlaylists() {
      return [];
    },
    async getPlaylistFingerprint() {
      return '0';
    },
    async getPlaylistTracks() {
      return [];
    },
    async searchTracks() {
      return [];
    },
    async addTracks() {},
    async removeTracks() {},
    async createPlaylist() {
      return { externalId: 'p1', platform: 'spotify', name: 'p1', trackCount: 0, isLikedPlaylist: false };
    },
  };

  const ctx = await buildApp({
    dataDir: tmpDir,
    plugins: [spotifyStub],
    enableScheduler: false,
    serveStatic: false,
  });

  try {
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password123' },
    });
    assert.equal(setupRes.statusCode, 200);
    const { token } = setupRes.json() as { token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    const enableRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/spotify/enable',
      headers: authHeader,
    });
    assert.equal(enableRes.statusCode, 200);

    const startRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/plugins/spotify/oauth/start?origin=http%3A%2F%2Flocalhost%3A5173&label=My+Spotify',
      headers: authHeader,
    });
    assert.equal(startRes.statusCode, 200);
    const startJson = startRes.json() as { url: string; redirectUri: string; state: string };
    assert.equal(startJson.redirectUri, 'http://127.0.0.1:5173/api/plugins/spotify/oauth/callback');
    assert.equal(
      new URL(startJson.url).searchParams.get('redirect_uri'),
      'http://127.0.0.1:5173/api/plugins/spotify/oauth/callback'
    );

    const statusPending = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/spotify/oauth/status?state=${encodeURIComponent(startJson.state)}`,
      headers: authHeader,
    });
    assert.equal(statusPending.statusCode, 200);
    assert.deepEqual(statusPending.json(), { status: 'pending' });

    const cbRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/spotify/oauth/callback?code=abc&state=${encodeURIComponent(startJson.state)}`,
    });
    assert.equal(cbRes.statusCode, 200);
    assert.match(cbRes.headers['content-type'] ?? '', /text\/html/);
    assert.match(cbRes.body, /msync:spotify-oauth/);
    assert.match(cbRes.body, /window\.close\(\)/);
    assert.match(cbRes.body, /Test &lt;Spotify&gt;/);
    assert.equal(exchangedRedirectUri, 'http://127.0.0.1:5173/api/plugins/spotify/oauth/callback');

    const statusDone = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/spotify/oauth/status?state=${encodeURIComponent(startJson.state)}`,
      headers: authHeader,
    });
    assert.equal(statusDone.statusCode, 200);
    assert.deepEqual(statusDone.json(), { status: 'success', displayName: 'Test <Spotify>' });

    const acctsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/accounts',
      headers: authHeader,
    });
    const acctsJson = acctsRes.json() as { accounts: Array<{ label: string; pluginId: string }> };
    assert.equal(acctsJson.accounts.length, 1);
    assert.equal(acctsJson.accounts[0]?.pluginId, 'spotify');
    assert.equal(acctsJson.accounts[0]?.label, 'My Spotify');

    const startErrRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/plugins/spotify/oauth/start',
      headers: authHeader,
    });
    const errState = (startErrRes.json() as { state: string }).state;
    const cbErrRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/spotify/oauth/callback?error=${encodeURIComponent('<denied>')}&state=${encodeURIComponent(errState)}`,
    });
    assert.equal(cbErrRes.statusCode, 200);
    assert.match(cbErrRes.body, /&lt;denied&gt;/);
    assert.doesNotMatch(cbErrRes.body, /<denied>/);

    const statusErr = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/spotify/oauth/status?state=${encodeURIComponent(errState)}`,
      headers: authHeader,
    });
    assert.deepEqual(statusErr.json(), { status: 'error', message: '<denied>' });
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatErrorDetails includes nested error causes and codes', () => {
  const root = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const top = new TypeError('fetch failed', { cause: root });
  const msg = formatErrorDetails(top);
  assert.match(msg, /fetch failed/);
  assert.match(msg, /ECONNRESET: socket hang up/);
});

test('fetchWithRetry retries transient network errors and surfaces cause + redacted URL on failure', async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;

  try {
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts < 3) {
        const cause = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        throw new TypeError('fetch failed', { cause });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const okRes = await fetchWithRetry(
      'https://api.spotify.com/v1/search?q=test&token=secret',
      {},
      { retries: 3, baseDelayMs: 5 }
    );
    assert.equal(okRes.status, 200);
    assert.equal(attempts, 3);

    globalThis.fetch = (async () => {
      const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      throw new TypeError('fetch failed', { cause });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchWithRetry(
          'https://api.spotify.com/v1/search?q=test&token=secret',
          {},
          { retries: 1, baseDelayMs: 5 }
        ),
      (err: Error) => {
        assert.match(err.message, /GET https:\/\/api\.spotify\.com\/v1\/search/);
        assert.doesNotMatch(err.message, /secret/);
        assert.match(err.message, /ECONNRESET: socket hang up/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('QQ Music crypto/cookie helpers parse QQ uin, WeChat wxuin, ptuiCB, hash33, and g_tk', () => {
  assert.equal(hash33('abc'), 108966);
  assert.equal(hash33('test_qrsig_value'), 1994121857);
  assert.equal(calcGtk('abc'), 193485963);
  assert.equal(calcGtk('test_qm_keyst'), 548091089);

  const cb = parsePtuiCB("ptuiCB('0','0','https://ptlogin.qq.com/jump?code=1','0','登录成功！','QQNick')");
  assert.equal(cb.code, '0');
  assert.equal(cb.redirectUrl, 'https://ptlogin.qq.com/jump?code=1');
  assert.equal(cb.nickname, 'QQNick');

  const qqCreds = parseQQCookie('uin=o012345678; qm_keyst=Q_H_L_abc123; extra=ignored');
  assert.equal(qqCreds.uin, '12345678');
  assert.equal(qqCreds.musickey, 'Q_H_L_abc123');
  assert.equal(qqCreds.loginType, 2);
  assert.match(qqCreds.cookie, /uin=(?:o0)?12345678/);
  assert.match(qqCreds.cookie, /qm_keyst=Q_H_L_abc123/);

  const mqttCookieHeader = cookiesObjectToHeader({
    qqmusic_uin: { value: '99887766' },
    qqmusic_key: { value: 'Q_H_L_mqtt_999' },
  });
  const mqttCreds = parseQQCookie(mqttCookieHeader);
  assert.equal(mqttCreds.uin, '99887766');
  assert.equal(mqttCreds.musickey, 'Q_H_L_mqtt_999');

  const wxCreds = parseQQCookie('wxuin=1152921504; wxopenid=op_xyz; qqmusic_key=W_X_key_999');
  assert.equal(wxCreds.uin, '1152921504');
  assert.equal(wxCreds.musickey, 'W_X_key_999');
  assert.equal(wxCreds.loginType, 1);
  assert.match(wxCreds.cookie, /wxuin=1152921504/);

  assert.throws(() => parseQQCookie('uin=12345'), /qm_keyst/);
});

function buildTestVarInt(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return Buffer.from(out);
}

function buildTestStr(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}

function buildTestConnAck(reasonCode: number, serverReference?: string): Buffer {
  const props = serverReference
    ? Buffer.concat([Buffer.from([0x1c]), buildTestStr(serverReference)])
    : Buffer.alloc(0);
  const body = Buffer.concat([
    Buffer.from([0x00, reasonCode]),
    buildTestVarInt(props.length),
    props,
  ]);
  return Buffer.concat([Buffer.from([0x20]), buildTestVarInt(body.length), body]);
}

function buildTestSubAck(packetId: number, reasonCode: number): Buffer {
  const body = Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff, 0x00, reasonCode]);
  return Buffer.concat([Buffer.from([0x90]), buildTestVarInt(body.length), body]);
}

function buildTestPublish(
  topic: string,
  userProperties: Record<string, string>,
  payloadJson: unknown,
  packetId = 7
): Buffer {
  const propParts: Buffer[] = [];
  for (const [k, v] of Object.entries(userProperties)) {
    propParts.push(Buffer.from([0x26]), buildTestStr(k), buildTestStr(v));
  }
  const props = Buffer.concat(propParts);
  const vh = Buffer.concat([
    buildTestStr(topic),
    Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]),
    buildTestVarInt(props.length),
    props,
  ]);
  const pl = Buffer.from(JSON.stringify(payloadJson), 'utf8');
  const body = Buffer.concat([vh, pl]);
  return Buffer.concat([Buffer.from([0x32]), buildTestVarInt(body.length), body]);
}

test('MQTT 5.0 codec encodes CONNECT/SUBSCRIBE and parses CONNACK/SUBACK/PUBLISH', () => {
  const conn = encodeMqttConnect({
    authMethod: 'pass',
    userProperties: { tmeAppID: 'qqmusic', business: 'management' },
  });
  assert.equal(conn[0], 0x10);
  const sub = encodeMqttSubscribe(1, 'management.qrcode_login/abc', { authorization: 'tmelogin' });
  assert.equal(sub[0], 0x82);

  const ca = parseMqttPacket(buildTestConnAck(157, '11.168.20.203:29001'));
  assert.equal(ca.type, 'connack');
  if (ca.type === 'connack') {
    assert.equal(ca.reasonCode, 157);
    assert.equal(ca.serverReference, '11.168.20.203:29001');
  }

  const sa = parseMqttPacket(buildTestSubAck(1, 0));
  assert.equal(sa.type, 'suback');
  if (sa.type === 'suback') {
    assert.deepEqual(sa.reasonCodes, [0]);
  }

  const pub = parseMqttPacket(
    buildTestPublish('management.qrcode_login/abc', { type: 'scanned' }, { appName: 'QQ音乐' })
  );
  assert.equal(pub.type, 'publish');
  if (pub.type === 'publish') {
    assert.equal(pub.qos, 1);
    assert.equal(pub.packetId, 7);
    assert.equal(pub.userProperties.type, 'scanned');
    assert.deepEqual(JSON.parse(pub.payload.toString('utf8')), { appName: 'QQ音乐' });
  }
});

test('QQMusicPlugin QR login, library sync operations, and 429 rate-limit handling', async () => {
  const connectedUrls: string[] = [];
  const sentPackets: Buffer[] = [];
  let activeSocket: { emitMessage: (buf: Buffer) => void; closed: boolean } | null = null;

  class MockMqttWebSocket extends EventTarget {
    binaryType = 'arraybuffer';
    readyState = 1;
    closed = false;

    constructor(url: string) {
      super();
      connectedUrls.push(url);
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      activeSocket = this;
      queueMicrotask(() => {
        this.dispatchEvent(new Event('open'));
      });
    }

    send(data: Buffer | ArrayBufferLike | ArrayBufferView | string): void {
      const buf = Buffer.isBuffer(data)
        ? data
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(String(data));
      sentPackets.push(buf);

      const ptype = buf[0]! & 0xf0;
      if (ptype === 0x10) {
        if (connectedUrls.length === 1) {
          queueMicrotask(() => this.emitMessage(buildTestConnAck(157, '11.168.20.203:29001')));
        } else {
          queueMicrotask(() => this.emitMessage(buildTestConnAck(0)));
        }
      } else if (ptype === 0x80) {
        queueMicrotask(() => this.emitMessage(buildTestSubAck(1, 0)));
      }
    }

    emitMessage(buf: Buffer): void {
      this.dispatchEvent(new MessageEvent('message', { data: buf }));
    }

    close(): void {
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  const plugin = createQQMusicPlugin({
    webSocketFactory: (url) => new MockMqttWebSocket(url) as unknown as WebSocket,
  });
  let reportedRateLimit: number | undefined;
  await plugin.init({
    config: {},
    fetchWithLimit: async (_accountId, fn) => fn(),
    reportRateLimit: (ms) => {
      reportedRateLimit = ms;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const origFetch = globalThis.fetch;
  const musicuCalls: Array<{ module: string; method: string; param: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.startsWith('https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            creator: { nick: 'QQ Tester', uin: '888888', headpic: 'https://img.example/avatar.jpg' },
            mymusic: [{ id: 900201, dirid: 201, title: '我喜欢', num0: 1 }],
            mydiss: { list: [{ dissid: 777001, dirid: 5, title: 'Chill Mix', subtitle: '2首' }] },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')) {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        { module: string; method: string; param: Record<string, unknown> }
      >;
      const reqKey = Object.keys(payload).find((k) => k !== 'comm')!;
      const call = payload[reqKey]!;
      musicuCalls.push(call);

      const comm = payload.comm as unknown as {
        ct?: number;
        cv?: number;
        uid?: string;
        sid?: string;
        tmeLoginType?: number;
      };
      if (call.module === 'music.getSession.session' && call.method === 'GetSession') {
        assert.equal(comm.ct, 11);
        assert.equal(comm.cv, 14090008);
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                session: { uid: 'srv-uid-1', sid: 'srv-sid-1' },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.login.LoginServer' && call.method === 'CreateQRCode') {
        assert.equal(comm.ct, 23);
        assert.equal(comm.cv, 0);
        assert.equal(comm.uid, 'srv-uid-1');
        assert.equal(comm.sid, 'srv-sid-1');
        assert.equal(call.param.tmeAppID, 'qqmusic');
        assert.equal(call.param.ct, 11);
        assert.equal(call.param.cv, 14090008);
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                errMsg: 'OK',
                qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=',
                qrcodeID: 'test-qq-qid-1',
                expiresIn: 900,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.login.LoginServer' && call.method === 'Login') {
        assert.equal(comm.tmeLoginType, 6);
        assert.equal(comm.ct, 11);
        assert.equal(comm.cv, 14090008);
        assert.equal(comm.uid, 'srv-uid-1');
        assert.equal(comm.sid, 'srv-sid-1');
        assert.equal(call.param.musicid, 888888);
        assert.equal(call.param.qrCodeID, 'test-qq-qid-1');
        assert.equal(call.param.token, 'AdiZI2_temp_qr_token');
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                musicid: 888888,
                str_musicid: '888888',
                musickey: 'Q_H_L_formal_musickey',
                loginType: 2,
                nick: 'QQ Tester',
                logo: 'https://img.example/avatar.jpg',
                encryptUin: 'oK-z7e-q',
                refresh_key: 'rk_1',
                refresh_token: 'rt_1',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.musicasset.PlaylistBaseRead' && call.method === 'GetPlaylistByUin') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                v_playlist: [
                  { tid: 900201, dirId: 201, dirName: '我喜欢', songNum: 1 },
                  { tid: 777001, dirId: 5, dirName: 'Chill Mix', songNum: 2 },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.srfDissInfo.aiDissInfo' && call.method === 'uniform_get_Dissinfo') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                total_song_num: 1,
                dirinfo: { songnum: 1, ctime: 1000, mtime: 2000 },
                songlist: [
                  {
                    id: 97773,
                    mid: '0039MnYb0qxYhV',
                    name: '晴天',
                    interval: 269,
                    time_public: '2003-07-31',
                    singer: [{ name: '周杰伦' }],
                    album: { name: '叶惠美', mid: '000MkMni19ClKG' },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.search.SearchCgiService') {
        if (call.param.query === 'rate_limit_trigger') {
          return new Response('', { status: 429, headers: { 'Retry-After': '12' } });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                body: {
                  song: {
                    list: [
                      {
                        id: 102065756,
                        mid: '001xd0HI0X9GNq',
                        name: '稻香',
                        interval: 223,
                        singer: [{ name: '周杰伦' }],
                        album: { name: '魔杰座', mid: '002Neh8l0NzvoT' },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.musicasset.PlaylistDetailWrite') {
        return new Response(
          JSON.stringify({ code: 0, req_0: { code: 0 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (call.module === 'music.musicasset.PlaylistBaseWrite') {
        return new Response(
          JSON.stringify({ code: 0, req_0: { code: 0, data: { tid: 888999, dirId: 12 } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;

  try {
    // 1. Universal QR login flow (CreateQRCode + MQTT redirect + scanned + cookies)
    const qrStart = await plugin.startQrLogin!();
    assert.ok(qrStart.key);
    assert.match(qrStart.qrImageDataUrl ?? '', /^data:image\/png;base64,/);
    assert.deepEqual(connectedUrls, [
      'wss://mu.y.qq.com/ws/handshake',
      'wss://mu.y.qq.com/ws/handshake/11.168.20.203:29001',
    ]);

    const p1 = await plugin.pollQrLogin!(qrStart.key);
    assert.equal(p1.status, 'waiting');

    activeSocket!.emitMessage(
      buildTestPublish(
        'management.qrcode_login/test-qq-qid-1',
        { type: 'scanned' },
        { appName: 'QQ音乐', expiresIn: 300 },
        11
      )
    );
    await new Promise((r) => setTimeout(r, 10));
    const p2 = await plugin.pollQrLogin!(qrStart.key);
    assert.equal(p2.status, 'scanned');

    activeSocket!.emitMessage(
      buildTestPublish(
        'management.qrcode_login/test-qq-qid-1',
        { type: 'cookies' },
        {
          cookies: {
            qqmusic_uin: { value: '888888' },
            qqmusic_key: { value: 'AdiZI2_temp_qr_token' },
            qrcode_id: { value: 'test-qq-qid-1' },
          },
          commConf: { domain: '.qq.com' },
        },
        12
      )
    );
    await new Promise((r) => setTimeout(r, 20));
    const p3 = await plugin.pollQrLogin!(qrStart.key);
    assert.equal(p3.status, 'authorized');
    assert.equal(p3.profile?.externalUserId, '888888');
    assert.equal(p3.profile?.displayName, 'QQ Tester');
    assert.equal(p3.credentials?.musickey, 'Q_H_L_formal_musickey');
    assert.equal(p3.credentials?.refreshKey, 'rk_1');
    assert.ok(musicuCalls.some((c) => c.module === 'music.login.LoginServer' && c.method === 'Login'));
    assert.equal(activeSocket?.closed, true);
    assert.ok(sentPackets.some((pkt) => (pkt[0]! & 0xf0) === 0x40)); // PUBACK sent

    const acctCtx = {
      accountId: 'qq-acct-1',
      externalUserId: '888888',
      credentials: p3.credentials!,
      onCredentialsUpdated: async () => {},
    };

    // 2. Playlists & tracks
    const playlists = await plugin.listPlaylists(acctCtx);
    assert.equal(playlists.length, 2);
    assert.equal(playlists[0]?.externalId, 'liked');
    assert.equal(playlists[0]?.isLikedPlaylist, true);
    assert.equal(playlists[1]?.externalId, '777001');

    const fp = await plugin.getPlaylistFingerprint(acctCtx, 'liked', true);
    assert.equal(fp, '1:1000:2000:97773');

    const tracks = await plugin.getPlaylistTracks(acctCtx, 'liked', true);
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, '晴天');
    assert.equal(tracks[0]?.durationMs, 269000);
    assert.equal(tracks[0]?.releaseDate, '2003-07-31');

    // 3. Search, add, remove, createPlaylist
    const searchRes = await plugin.searchTracks(acctCtx, '稻香 周杰伦', 5);
    assert.equal(searchRes.length, 1);
    assert.equal(searchRes[0]?.externalId, '102065756');

    await plugin.addTracks(acctCtx, 'liked', true, ['102065756']);
    const addCall = musicuCalls.find((c) => c.method === 'AddSonglist');
    assert.equal(addCall?.param.dirId, 201);
    assert.deepEqual(addCall?.param.v_songInfo, [{ songType: 0, songId: 102065756 }]);

    await plugin.removeTracks(acctCtx, '777001', false, ['97773']);
    const delCall = musicuCalls.find((c) => c.method === 'DelSonglist');
    assert.equal(delCall?.param.dirId, 5);

    const created = await plugin.createPlaylist(acctCtx, 'New QQ List');
    assert.equal(created.externalId, '888999');

    // 4. Rate limit 429 propagates RateLimitError and triggers reportRateLimit
    await assert.rejects(
      () => plugin.searchTracks(acctCtx, 'rate_limit_trigger'),
      (err: Error) => err.name === 'RateLimitError'
    );
    assert.equal(reportedRateLimit, 12_000);
  } finally {
    globalThis.fetch = origFetch;
    await plugin.dispose();
  }
});

test('Server routes expose QQ Music QR endpoints and cookie account onboarding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-qq-routes-'));
  const qqPlugin = createQQMusicPlugin();
  const origStart = qqPlugin.startQrLogin!.bind(qqPlugin);
  qqPlugin.startQrLogin = async () => ({
    key: 'qq-qr-key-1',
    qrUrl: 'data:image/png;base64,AAAA',
    qrImageDataUrl: 'data:image/png;base64,AAAA',
  });
  qqPlugin.pollQrLogin = async () => ({
    status: 'authorized',
    profile: { externalUserId: '777123', displayName: 'QQ Route User' },
    credentials: { uin: '777123', musickey: 'mk_1', loginType: 2, cookie: 'uin=777123; qm_keyst=mk_1' },
  });
  void origStart;

  const ctx = await buildApp({
    dataDir: tmpDir,
    plugins: [qqPlugin],
    enableScheduler: false,
    serveStatic: false,
  });

  try {
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password123' },
    });
    const { token } = setupRes.json() as { token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    const enableRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/qq-music/enable',
      headers: authHeader,
    });
    assert.equal(enableRes.statusCode, 200);

    const qrStartRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/qq-music/qr/start',
      headers: authHeader,
    });
    assert.equal(qrStartRes.statusCode, 200);
    assert.equal((qrStartRes.json() as { key: string }).key, 'qq-qr-key-1');

    const qrPollRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/plugins/qq-music/qr/poll?key=qq-qr-key-1&label=My+QQ',
      headers: authHeader,
    });
    assert.equal(qrPollRes.statusCode, 200);
    const pollJson = qrPollRes.json() as { status: string; account: { pluginId: string; label: string } };
    assert.equal(pollJson.status, 'authorized');
    assert.equal(pollJson.account.pluginId, 'qq-music');
    assert.equal(pollJson.account.label, 'My QQ');
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QQ Music WeChat 64-bit wxuin preserves all cookies, int64 precision, and uses musicu fallback when homepage returns 1000', async () => {
  const wxUin = '1152921504748418765';
  const rawCookie = `qqmusic_uin=${wxUin}; qqmusic_key=W_X_test_key; wxrefresh_token=wx_ref_1; login_type=2`;
  const creds = parseQQCookie(rawCookie);

  assert.equal(creds.uin, wxUin);
  assert.equal(creds.loginType, 1);
  assert.match(creds.cookie, /wxrefresh_token=wx_ref_1/);
  assert.match(creds.cookie, /login_type=2/);
  assert.doesNotMatch(creds.cookie, /p_uin=/);

  const jsonBody = serializeMusicuJson({
    comm: { uin: creds.uin },
    req_0: { param: { uin: int64JsonValue(creds.uin) } },
  });
  assert.match(jsonBody, /"uin":1152921504748418765/);

  const plugin = createQQMusicPlugin();
  await plugin.init({
    config: {},
    fetchWithLimit: async (_id, fn) => fn(),
    reportRateLimit: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const origFetch = globalThis.fetch;
  let capturedMusicuBody = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg')) {
      return new Response(JSON.stringify({ code: 1000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')) {
      capturedMusicuBody = String(init?.body ?? '');
      const parsed = JSON.parse(capturedMusicuBody) as Record<
        string,
        { method?: string }
      >;
      if (parsed.req_0?.method === 'GetPlaylistByUin') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                v_playlist: [{ tid: 555001, dirId: 201, dirName: '我喜欢', songNum: 42 }],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          req_0: { code: 0, data: { nickname: 'WeChat Music Fan' } },
          req_1: {
            code: 0,
            data: {
              v_playlist: [{ tid: 555001, dirId: 201, dirName: '我喜欢', songNum: 42 }],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    const acct = {
      accountId: 'wx-acct',
      externalUserId: wxUin,
      credentials: creds as unknown as Record<string, unknown>,
      onCredentialsUpdated: async () => {},
    };
    const profile = await plugin.verifyAccount(acct);
    assert.equal(profile.externalUserId, wxUin);
    assert.equal(profile.displayName, 'WeChat Music Fan');
    assert.match(capturedMusicuBody, /"uin":1152921504748418765/);

    const playlists = await plugin.listPlaylists(acct);
    assert.equal(playlists.length, 1);
    assert.equal(playlists[0]?.externalId, 'liked');
    assert.equal(playlists[0]?.trackCount, 42);
  } finally {
    globalThis.fetch = origFetch;
    await plugin.dispose();
  }
});

test('QQ Music WeChat 64-bit QR login exchanges temp token preserving int64 and rejects failed exchanges', async () => {
  const wxUin = '1152921504748418765';
  let activeSocket: { emitMessage: (buf: Buffer) => void } | null = null;
  let qrCounter = 0;

  class MockWs extends EventTarget {
    binaryType = 'arraybuffer';
    readyState = 1;
    constructor() {
      super();
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      activeSocket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(data: Buffer | ArrayBufferLike | ArrayBufferView | string): void {
      const buf = Buffer.isBuffer(data)
        ? data
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(String(data));
      const ptype = buf[0]! & 0xf0;
      if (ptype === 0x10) {
        queueMicrotask(() => this.emitMessage(buildTestConnAck(0)));
      } else if (ptype === 0x80) {
        queueMicrotask(() => this.emitMessage(buildTestSubAck(1, 0)));
      }
    }
    emitMessage(buf: Buffer): void {
      this.dispatchEvent(new MessageEvent('message', { data: buf }));
    }
    close(): void {
      this.readyState = 3;
    }
  }

  const plugin = createQQMusicPlugin({
    webSocketFactory: () => new MockWs() as unknown as WebSocket,
  });
  await plugin.init({
    config: {},
    fetchWithLimit: async (_id, fn) => fn(),
    reportRateLimit: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const origFetch = globalThis.fetch;
  let capturedLoginRawBody = '';
  let failNextExchange = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg')) {
      return new Response(JSON.stringify({ code: 1000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')) {
      const rawBody = String(init?.body ?? '');
      const parsed = JSON.parse(rawBody) as {
        req_0?: { module?: string; method?: string; param?: Record<string, unknown> };
      };
      const req = parsed.req_0;
      if (req?.module === 'music.getSession.session') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: { code: 0, data: { session: { uid: 'wx-uid', sid: 'wx-sid' } } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (req?.module === 'music.login.LoginServer' && req.method === 'CreateQRCode') {
        qrCounter += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=',
                qrcodeID: `wx-qid-${qrCounter}`,
                expiresIn: 900,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (req?.module === 'music.login.LoginServer' && req.method === 'Login') {
        capturedLoginRawBody = rawBody;
        if (failNextExchange) {
          return new Response(
            JSON.stringify({ code: 0, req_0: { code: 50000, data: { errMsg: 'Token invalid' } } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                musicid: 1152921504748418800,
                str_musicid: wxUin,
                musickey: 'W_X_formal_key',
                loginType: 1,
                nick: 'WeChat QR Nick',
                logo: 'https://img.example/wx.jpg',
                encryptUin: 'ewx_1',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (req?.module === 'music.UserInfo.userInfoServer') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: { code: 0, data: { nickname: 'WeChat QR Nick' } },
            req_1: { code: 0, data: { v_playlist: [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    // Success path with 64-bit wxuin int64 serialization
    const qr1 = await plugin.startQrLogin!();
    activeSocket!.emitMessage(
      buildTestPublish(
        'management.qrcode_login/wx-qid-1',
        { type: 'cookies' },
        {
          cookies: {
            qqmusic_uin: { value: wxUin },
            qqmusic_key: { value: 'AdiZI2_wx_temp_token' },
            qrcode_id: { value: 'wx-qid-1' },
          },
        },
        1
      )
    );
    await new Promise((r) => setTimeout(r, 20));
    const poll1 = await plugin.pollQrLogin!(qr1.key);
    assert.equal(poll1.status, 'authorized');
    assert.match(capturedLoginRawBody, /"musicid":1152921504748418765/);
    assert.equal(poll1.credentials?.uin, wxUin);
    assert.equal(poll1.credentials?.loginType, 1);
    assert.equal(poll1.credentials?.musickey, 'W_X_formal_key');
    assert.match(String(poll1.credentials?.cookie), /wxuin=1152921504748418765/);
    assert.match(String(poll1.credentials?.cookie), /qm_keyst=W_X_formal_key/);
    assert.equal(poll1.profile?.displayName, 'WeChat QR Nick');

    // Failed exchange must expire instead of saving temp token
    failNextExchange = true;
    const qr2 = await plugin.startQrLogin!();
    activeSocket!.emitMessage(
      buildTestPublish(
        'management.qrcode_login/wx-qid-2',
        { type: 'cookies' },
        {
          cookies: {
            qqmusic_uin: { value: wxUin },
            qqmusic_key: { value: 'AdiZI2_expired_token' },
            qrcode_id: { value: 'wx-qid-2' },
          },
        },
        2
      )
    );
    await new Promise((r) => setTimeout(r, 20));
    const poll2 = await plugin.pollQrLogin!(qr2.key);
    assert.equal(poll2.status, 'expired');
    assert.match(poll2.message ?? '', /50000/);
  } finally {
    globalThis.fetch = origFetch;
    await plugin.dispose();
  }
});

test('Account cookie renewal updates expired account in-place and rejects mismatched user', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-renew-cookie-'));
  let nextQrPollUser = { externalUserId: '1001', displayName: 'User One', cookie: 'qr_cookie_1' };

  const neteaseStub: MusicPlatformPlugin = {
    manifest: {
      id: 'netease',
      name: 'Netease Cloud Music',
      version: '1.0.0',
      description: 'Netease stub',
      ready: true,
      authMethods: ['qr', 'cookie'],
      defaultRateLimit: { requestsPerMinute: 20, maxConcurrency: 1, minDelayMs: 0, jitterMs: 0 },
      configSchema: [],
    },
    async init() {},
    async dispose() {},
    async validateCookie(cookie) {
      if (cookie === 'wrong_user_cookie') {
        return {
          profile: { externalUserId: '9999', displayName: 'Other User' },
          credentials: { cookie },
        };
      }
      if (cookie === 'old_cookie' || cookie === 'new_cookie') {
        return {
          profile: { externalUserId: '1001', displayName: 'User One' },
          credentials: { cookie },
        };
      }
      throw new Error('Invalid cookie');
    },
    async startQrLogin() {
      return { key: 'qr-key-1', qrUrl: 'https://music.163.com/login?codekey=qr-key-1' };
    },
    async pollQrLogin() {
      return {
        status: 'authorized',
        profile: {
          externalUserId: nextQrPollUser.externalUserId,
          displayName: nextQrPollUser.displayName,
        },
        credentials: { cookie: nextQrPollUser.cookie },
      };
    },
    async verifyAccount(acct) {
      const c = String(acct.credentials.cookie ?? '');
      if (c === 'old_cookie') {
        throw new Error('Netease session expired');
      }
      return { externalUserId: acct.externalUserId, displayName: 'User One' };
    },
    async listPlaylists() {
      return [];
    },
    async getPlaylistFingerprint() {
      return '0';
    },
    async getPlaylistTracks() {
      return [];
    },
    async searchTracks() {
      return [];
    },
    async addTracks() {},
    async removeTracks() {},
    async createPlaylist() {
      return { externalId: 'p1', platform: 'netease', name: 'p1', trackCount: 0, isLikedPlaylist: false };
    },
  };

  const ctx = await buildApp({
    dataDir: tmpDir,
    plugins: [neteaseStub],
    enableScheduler: false,
    serveStatic: false,
  });

  try {
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password123' },
    });
    assert.equal(setupRes.statusCode, 200);
    const { token } = setupRes.json() as { token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    await ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/netease/enable',
      headers: authHeader,
    });

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: authHeader,
      payload: { pluginId: 'netease', label: 'Main Netease', cookie: 'old_cookie' },
    });
    assert.equal(createRes.statusCode, 200);
    const created = (createRes.json() as { account: { id: string; label: string; status: string } }).account;

    // Expire via failed verify
    const verifyFail = await ctx.app.inject({
      method: 'POST',
      url: `/api/accounts/${created.id}/verify`,
      headers: authHeader,
    });
    assert.equal(verifyFail.statusCode, 400);
    assert.equal(ctx.accountStore.getAccount(created.id)?.status, 'expired');
    assert.match(ctx.accountStore.getAccount(created.id)?.lastError ?? '', /expired/);

    // Empty cookie rejected
    const emptyRes = await ctx.app.inject({
      method: 'PUT',
      url: `/api/accounts/${created.id}/cookie`,
      headers: authHeader,
      payload: { cookie: '   ' },
    });
    assert.equal(emptyRes.statusCode, 400);

    // Mismatched externalUserId rejected and account remains expired
    const mismatchRes = await ctx.app.inject({
      method: 'PUT',
      url: `/api/accounts/${created.id}/cookie`,
      headers: authHeader,
      payload: { cookie: 'wrong_user_cookie' },
    });
    assert.equal(mismatchRes.statusCode, 400);
    assert.match((mismatchRes.json() as { error: string }).error, /different account/);
    assert.equal(ctx.accountStore.getAccount(created.id)?.status, 'expired');

    // Valid cookie renews in-place preserving id & label
    const renewRes = await ctx.app.inject({
      method: 'PUT',
      url: `/api/accounts/${created.id}/cookie`,
      headers: authHeader,
      payload: { cookie: 'new_cookie' },
    });
    assert.equal(renewRes.statusCode, 200);
    const renewed = (renewRes.json() as {
      account: { id: string; label: string; status: string; lastError: string | null; authType: string };
    }).account;
    assert.equal(renewed.id, created.id);
    assert.equal(renewed.label, 'Main Netease');
    assert.equal(renewed.status, 'connected');
    assert.equal(renewed.lastError, null);
    assert.equal(renewed.authType, 'cookie');

    const verifyOk = await ctx.app.inject({
      method: 'POST',
      url: `/api/accounts/${created.id}/verify`,
      headers: authHeader,
    });
    assert.equal(verifyOk.statusCode, 200);

    // Also test in-place QR renewal with accountId
    ctx.accountStore.updateStatus(created.id, 'expired', { lastError: 'expired again' });
    nextQrPollUser = { externalUserId: '9999', displayName: 'Other User', cookie: 'qr_other' };
    const qrMismatch = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/netease/qr/poll?key=qr-key-1&accountId=${encodeURIComponent(created.id)}`,
      headers: authHeader,
    });
    assert.equal(qrMismatch.statusCode, 400);
    assert.equal(ctx.accountStore.getAccount(created.id)?.status, 'expired');

    nextQrPollUser = { externalUserId: '1001', displayName: 'User One', cookie: 'qr_cookie_1' };
    const qrRenew = await ctx.app.inject({
      method: 'GET',
      url: `/api/plugins/netease/qr/poll?key=qr-key-1&accountId=${encodeURIComponent(created.id)}`,
      headers: authHeader,
    });
    assert.equal(qrRenew.statusCode, 200);
    const qrBody = qrRenew.json() as {
      account: { id: string; label: string; status: string; authType: string };
    };
    assert.equal(qrBody.account.id, created.id);
    assert.equal(qrBody.account.label, 'Main Netease');
    assert.equal(qrBody.account.status, 'connected');
    assert.equal(qrBody.account.authType, 'qr');
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
