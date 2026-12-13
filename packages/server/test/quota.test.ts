import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  RateLimitError,
  type AccountProfile,
  type MusicPlatformPlugin,
  type PlatformId,
  type Playlist,
  type PluginAccountContext,
  type PluginManifest,
  type PluginRuntimeContext,
  type Track,
} from '@msync/shared';
import { createNeteasePlugin } from '@msync/plugin-netease';
import { createSpotifyPlugin } from '@msync/plugin-spotify';
import { buildApp } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit/limiter.js';

class QuotaMockPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest;
  public ctx: PluginRuntimeContext | null = null;
  public playlists = new Map<string, Track[]>();
  public playlistVersions = new Map<string, number>();
  public catalog: Track[] = [];
  public addBatches: string[][] = [];
  public searchQueries: string[] = [];
  public failSearchOnCall: number | null = null;

  constructor(
    id: PlatformId,
    name: string,
    defaultRateLimit: PluginManifest['defaultRateLimit'] = {
      requestsPerMinute: 120,
      maxConcurrency: 2,
      minDelayMs: 0,
      jitterMs: 0,
      maxSearchesPerRun: 0,
    },
    configSchema: PluginManifest['configSchema'] = []
  ) {
    this.manifest = {
      id,
      name,
      version: '1.0.0',
      description: `Quota Mock ${name}`,
      ready: true,
      authMethods: ['cookie'],
      defaultRateLimit,
      configSchema,
    };
  }

  async init(ctx: PluginRuntimeContext): Promise<void> {
    this.ctx = ctx;
  }

  async dispose(): Promise<void> {
    this.ctx = null;
  }

  async validateCookie(cookie: string) {
    return {
      profile: { externalUserId: `user-${cookie}`, displayName: `User ${cookie}` },
      credentials: { cookie },
    };
  }

  async verifyAccount(acct: PluginAccountContext): Promise<AccountProfile> {
    return { externalUserId: acct.externalUserId, displayName: `Verified ${acct.externalUserId}` };
  }

  async listPlaylists(): Promise<Playlist[]> {
    return [
      {
        externalId: 'liked',
        platform: this.manifest.id,
        name: 'Liked Songs',
        trackCount: (this.playlists.get('liked') ?? []).length,
        isLikedPlaylist: true,
      },
    ];
  }

  async getPlaylistFingerprint(_acct: PluginAccountContext, playlistId: string): Promise<string> {
    const ver = this.playlistVersions.get(playlistId) ?? 1;
    return `${playlistId}:v${ver}:${(this.playlists.get(playlistId) ?? []).length}`;
  }

  async getPlaylistTracks(_acct: PluginAccountContext, playlistId: string): Promise<Track[]> {
    return [...(this.playlists.get(playlistId) ?? [])];
  }

  async searchTracks(_acct: PluginAccountContext, query: string): Promise<Track[]> {
    return this.ctx!.fetchWithLimit(null, async () => {
      this.searchQueries.push(query);
      if (this.failSearchOnCall !== null && this.searchQueries.length >= this.failSearchOnCall) {
        const retryMs = 3600_000;
        this.ctx!.reportRateLimit(retryMs, 'Mock 429');
        throw new RateLimitError('Mock Spotify 429', retryMs, this.manifest.id);
      }
      const q = query.toLowerCase();
      return this.catalog.filter(
        (t) =>
          t.title.toLowerCase().includes(q.split(' ')[0] ?? q) ||
          t.artists.some((a) => q.includes(a.toLowerCase()))
      );
    });
  }

  async addTracks(
    _acct: PluginAccountContext,
    playlistId: string,
    _isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    this.addBatches.push([...trackIds]);
    const list = this.playlists.get(playlistId) ?? [];
    for (const id of trackIds) {
      const found = this.catalog.find((t) => t.externalId === id);
      if (found && !list.some((x) => x.externalId === id)) {
        list.push(found);
      }
    }
    this.playlists.set(playlistId, list);
    this.playlistVersions.set(playlistId, (this.playlistVersions.get(playlistId) ?? 1) + 1);
  }

  async removeTracks(
    _acct: PluginAccountContext,
    playlistId: string,
    _isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    const removeSet = new Set(trackIds);
    const list = (this.playlists.get(playlistId) ?? []).filter((t) => !removeSet.has(t.externalId));
    this.playlists.set(playlistId, list);
    this.playlistVersions.set(playlistId, (this.playlistVersions.get(playlistId) ?? 1) + 1);
  }

  async createPlaylist(_acct: PluginAccountContext, name: string): Promise<Playlist> {
    return {
      externalId: name,
      platform: this.manifest.id,
      name,
      trackCount: 0,
      isLikedPlaylist: false,
    };
  }
}

async function createAuthApp(plugins: MusicPlatformPlugin[], dataDir: string) {
  const ctx = await buildApp({
    dataDir,
    plugins,
    enableScheduler: false,
    serveStatic: false,
  });

  const setupRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { username: 'admin', password: 'password123' },
  });
  const token = (setupRes.json() as { token: string }).token;
  return { ctx, authHeader: { Authorization: `Bearer ${token}` } };
}

test('RateLimiter fails fast on long cooldowns (>60s) and rejects queued tasks', async () => {
  const limiter = new RateLimiter('spotify', {
    requestsPerMinute: 600,
    maxConcurrency: 1,
    minDelayMs: 20,
    jitterMs: 0,
  });

  try {
    const queued = limiter.execute(null, async () => 'should-not-run-after-pause');
    // Second queued task waits behind first, then sees long pause when pump checks queue
    const queued2 = limiter.execute(null, async () => 'second');

    limiter.reportRateLimit(120_000, 'Daily cap');

    await assert.rejects(queued2, (err: unknown) => err instanceof RateLimitError && err.code === 'RATE_LIMITED');
    await Promise.allSettled([queued]);

    const startedAt = Date.now();
    await assert.rejects(
      limiter.execute(null, async () => 'never'),
      (err: unknown) => err instanceof RateLimitError && err.retryAfterMs > 60_000
    );
    assert.ok(Date.now() - startedAt < 250);
  } finally {
    limiter.dispose();
  }
});

test('PluginManager persists cooldown across restart, clears on Spotify clientId change, and upgrades legacy Spotify defaults', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-quota-pm-'));
  try {
    const makePlugins = () => [
      new QuotaMockPlugin(
        'spotify',
        'Spotify',
        {
          requestsPerMinute: 12,
          maxConcurrency: 1,
          minDelayMs: 1200,
          jitterMs: 300,
          maxSearchesPerRun: 120,
        },
        [{ key: 'clientId', label: 'Client ID', type: 'text' }]
      ),
    ];

    const first = await createAuthApp(makePlugins(), tmpDir);
    await first.ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/spotify/enable',
      headers: first.authHeader,
    });

    // Simulate untouched legacy Spotify rate limit row in DB
    first.ctx.db
      .prepare('UPDATE plugins SET rate_limit_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          requestsPerMinute: 30,
          maxConcurrency: 2,
          minDelayMs: 350,
          jitterMs: 200,
        }),
        'spotify'
      );

    // Trigger long rate-limit cooldown
    const spPlugin = makePlugins()[0]!;
    await first.ctx.close();

    // Reopen: legacy default should be upgraded automatically
    const secondCtx = await buildApp({
      dataDir: tmpDir,
      plugins: [spPlugin],
      enableScheduler: false,
      serveStatic: false,
    });
    const view = secondCtx.pluginManager.getPluginView('spotify');
    assert.equal(view.rateLimit.requestsPerMinute, 12);
    assert.equal(view.rateLimit.maxSearchesPerRun, 120);

    // Report long cooldown and verify persistence across restart
    spPlugin.ctx!.reportRateLimit(180_000, 'Quota cap');
    assert.ok(secondCtx.pluginManager.getPausedUntilMs('spotify') > Date.now() + 60_000);
    await secondCtx.close();

    const thirdCtx = await buildApp({
      dataDir: tmpDir,
      plugins: makePlugins(),
      enableScheduler: false,
      serveStatic: false,
    });
    assert.ok(thirdCtx.pluginManager.getPausedUntilMs('spotify') > Date.now() + 60_000);

    // Changing Spotify clientId clears the stored cooldown
    await thirdCtx.pluginManager.updateSettings('spotify', {
      config: { clientId: 'new-spotify-app-id' },
    });
    assert.equal(thirdCtx.pluginManager.getPausedUntilMs('spotify'), 0);
    await thirdCtx.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SyncEngine enforces per-run search budget, single-query Spotify cap, skips unsafe deletions, and flushes 50-track batches cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-quota-engine-'));
  let ctx: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    const neteaseMock = new QuotaMockPlugin('netease', 'Netease');
    const spotifyMock = new QuotaMockPlugin('spotify', 'Spotify', {
      requestsPerMinute: 120,
      maxConcurrency: 2,
      minDelayMs: 0,
      jitterMs: 0,
      maxSearchesPerRun: 2,
    });

    const created = await createAuthApp([neteaseMock, spotifyMock], tmpDir);
    ctx = created.ctx;
    const { authHeader } = created;

    await ctx.app.inject({ method: 'POST', url: '/api/plugins/netease/enable', headers: authHeader });
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/spotify/enable', headers: authHeader });

    // Source has 4 uncached tracks: 1 unmatched (would trigger 2 queries if not capped for spotify) + 3 matchable
    const neTracks: Track[] = [
      {
        externalId: 'ne-miss',
        platform: 'netease',
        title: 'Missing Song (Live Version)',
        artists: ['Ghost Artist'],
        album: 'None',
        durationMs: 200_000,
      },
      {
        externalId: 'ne-1',
        platform: 'netease',
        title: 'Track One',
        artists: ['Artist A'],
        album: 'Album A',
        durationMs: 210_000,
      },
      {
        externalId: 'ne-2',
        platform: 'netease',
        title: 'Track Two',
        artists: ['Artist B'],
        album: 'Album B',
        durationMs: 220_000,
      },
      {
        externalId: 'ne-3',
        platform: 'netease',
        title: 'Track Three',
        artists: ['Artist C'],
        album: 'Album C',
        durationMs: 230_000,
      },
    ];
    neteaseMock.playlists.set('liked', neTracks);
    spotifyMock.catalog = [
      {
        externalId: 'sp-1',
        platform: 'spotify',
        title: 'Track One',
        artists: ['Artist A'],
        album: 'Album A',
        durationMs: 210_000,
      },
      {
        externalId: 'sp-2',
        platform: 'spotify',
        title: 'Track Two',
        artists: ['Artist B'],
        album: 'Album B',
        durationMs: 220_000,
      },
      {
        externalId: 'sp-3',
        platform: 'spotify',
        title: 'Track Three',
        artists: ['Artist C'],
        album: 'Album C',
        durationMs: 230_000,
      },
      {
        externalId: 'sp-extra',
        platform: 'spotify',
        title: 'Extra Track',
        artists: ['Nobody'],
        album: 'Extra',
        durationMs: 180_000,
      },
    ];
    // Pre-populate destination with an extra track to test deletion safety during partial budget runs
    spotifyMock.playlists.set('liked', [spotifyMock.catalog[3]!]);

    const neAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'netease', label: 'NE', cookie: 'ne' },
      })
    ).json() as { account: { id: string } };
    const spAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'spotify', label: 'SP', cookie: 'sp' },
      })
    ).json() as { account: { id: string } };

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Budget Rule',
          sourceAccountId: neAcc.account.id,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAcc.account.id,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          allowDeletions: true,
          maxDeleteRatio: 1,
        },
      })
    ).json() as { rule: { id: string } };

    // Pre-save confident mapping for Track Three so it syncs even after budget hits on Track Two
    ctx.syncEngine.saveMapping('netease', 'ne-3', 'spotify', spotifyMock.catalog[2]!, 'confident', 1, 'manual');

    // Run 1: budget = 2 searches (Missing Song takes 1 query due to Spotify 1-query cap, Track One takes 1 -> budget exhausted before Track Two, Track Three still adds from mapping!)
    const run1Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: {},
    });
    assert.equal(run1Res.statusCode, 200);
    const run1 = (run1Res.json() as { run: { status: string; addedCount: number; removedCount: number } }).run;
    assert.equal(run1.status, 'partial');
    assert.equal(run1.addedCount, 2); // Track One + cached Track Three
    assert.equal(run1.removedCount, 0); // Must NOT delete Extra Track on incomplete scan
    assert.equal(spotifyMock.searchQueries.length, 2);
    assert.equal(
      spotifyMock.searchQueries.filter((q) => q.toLowerCase().includes('missing song')).length,
      1
    );
    assert.equal(ctx.syncEngine.getRule(ruleRes.rule.id)?.lastSourceFingerprint, null);

    // Run 2 with budget raised: searches only Track Two, completes, and removes Extra Track
    await ctx.pluginManager.updateSettings('spotify', { rateLimit: { maxSearchesPerRun: 10 } });
    const run2Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: {},
    });
    const run2 = (run2Res.json() as { run: { status: string; addedCount: number; removedCount: number } }).run;
    assert.equal(run2.status, 'completed');
    assert.equal(run2.addedCount, 1); // Track Two
    assert.equal(run2.removedCount, 1); // Extra Track deleted cleanly once full scan finished
    assert.equal(spotifyMock.searchQueries.length, 3);

    // Part B: 55 mapped tracks flush in 50 + 5 batches with 1 pre_sync snapshot
    const bulkTracks: Track[] = [];
    for (let i = 1; i <= 55; i++) {
      const s: Track = {
        externalId: `bulk-ne-${i}`,
        platform: 'netease',
        title: `Bulk ${i}`,
        artists: [`Bulk Artist ${i}`],
        album: 'Bulk Album',
        durationMs: 190_000,
      };
      const d: Track = { ...s, externalId: `bulk-sp-${i}`, platform: 'spotify' };
      bulkTracks.push(s);
      spotifyMock.catalog.push(d);
      ctx.syncEngine.saveMapping('netease', s.externalId, 'spotify', d, 'confident', 1, 'manual');
    }
    neteaseMock.playlists.set('liked', bulkTracks);
    neteaseMock.playlistVersions.set('liked', 99);
    spotifyMock.addBatches = [];

    const run3Res = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: {},
    });
    const run3 = (run3Res.json() as {
      run: { status: string; addedCount: number; snapshotIds: string[] };
    }).run;
    assert.equal(run3.status, 'completed');
    assert.equal(run3.addedCount, 55);
    assert.deepEqual(
      spotifyMock.addBatches.map((b) => b.length),
      [40, 15]
    );
    assert.equal(run3.snapshotIds.length, 1);
  } finally {
    await ctx?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SyncEngine stops gracefully on 429, scheduler skips cooldown rules, and recoverStaleRuns cleans up orphaned runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-quota-429-'));
  let ctx: Awaited<ReturnType<typeof buildApp>> | null = null;
  let reopened: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    const neteaseMock = new QuotaMockPlugin('netease', 'Netease');
    const spotifyMock = new QuotaMockPlugin('spotify', 'Spotify', {
      requestsPerMinute: 120,
      maxConcurrency: 1,
      minDelayMs: 0,
      jitterMs: 0,
      maxSearchesPerRun: 100,
    });
    spotifyMock.failSearchOnCall = 2;

    const created = await createAuthApp([neteaseMock, spotifyMock], tmpDir);
    ctx = created.ctx;
    const { authHeader } = created;
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/netease/enable', headers: authHeader });
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/spotify/enable', headers: authHeader });

    const preMatchedNe: Track[] = [];
    const preMatchedSp: Track[] = [];
    for (let i = 1; i <= 40; i++) {
      const s: Track = {
        externalId: `pre-n-${i}`,
        platform: 'netease',
        title: `Pre ${i}`,
        artists: [`PA ${i}`],
        album: 'Pre Album',
        durationMs: 200_000,
      };
      const d: Track = { ...s, externalId: `pre-s-${i}`, platform: 'spotify' };
      preMatchedNe.push(s);
      preMatchedSp.push(d);
      ctx.syncEngine.saveMapping('netease', s.externalId, 'spotify', d, 'confident', 1, 'manual');
    }

    neteaseMock.playlists.set('liked', [
      ...preMatchedNe,
      { externalId: 'n1', platform: 'netease', title: 'Hit 1', artists: ['A1'], album: 'Al1', durationMs: 200_000 },
      { externalId: 'n2', platform: 'netease', title: 'Hit 2', artists: ['A2'], album: 'Al2', durationMs: 200_000 },
    ]);
    spotifyMock.catalog = [
      ...preMatchedSp,
      { externalId: 's1', platform: 'spotify', title: 'Hit 1', artists: ['A1'], album: 'Al1', durationMs: 200_000 },
      { externalId: 's2', platform: 'spotify', title: 'Hit 2', artists: ['A2'], album: 'Al2', durationMs: 200_000 },
    ];

    const neAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'netease', label: 'NE', cookie: 'ne' },
      })
    ).json() as { account: { id: string } };
    const spAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'spotify', label: 'SP', cookie: 'sp' },
      })
    ).json() as { account: { id: string } };

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Rate Limit Rule',
          sourceAccountId: neAcc.account.id,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAcc.account.id,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          scheduleMode: 'auto',
          autoPollMinutes: 1,
        },
      })
    ).json() as { rule: { id: string } };

    // Run 1: First 40 mapped tracks flush incrementally, Search 1 matches Hit 1 (pending), Search 2 throws 429
    const run = await ctx.syncEngine.runSyncRule(ruleRes.rule.id, { trigger: 'manual' });
    assert.equal(run.status, 'partial');
    assert.equal(run.addedCount, 40);
    assert.ok(run.errorMessage?.includes('429'));
    const statusRows = ctx.db
      .prepare('SELECT source_track_id, status FROM song_sync_items WHERE rule_id = ?')
      .all(ruleRes.rule.id) as Array<{ source_track_id: string; status: string }>;
    const bySrc = new Map(statusRows.map((r) => [r.source_track_id, r.status]));
    assert.equal(bySrc.get('pre-n-1'), 'synced');
    assert.equal(bySrc.get('n1'), 'pending');

    // Scheduler must skip auto-watch polling while Spotify is in cooldown
    const searchesBeforeTick = spotifyMock.searchQueries.length;
    await ctx.scheduler.tickAutoWatchers();
    assert.equal(spotifyMock.searchQueries.length, searchesBeforeTick);

    // Simulate orphaned running row and verify recoverStaleRuns cleans it on restart
    ctx.db
      .prepare(
        `INSERT INTO sync_runs (id, rule_id, trigger, dry_run, status, started_at)
         VALUES ('orphan-run-1', ?, 'auto', 0, 'running', ?)`
      )
      .run(ruleRes.rule.id, new Date().toISOString());
    await ctx.close();
    ctx = null;

    reopened = await buildApp({
      dataDir: tmpDir,
      plugins: [neteaseMock, spotifyMock],
      enableScheduler: false,
      serveStatic: false,
    });
    const orphan = reopened.syncEngine.getRun('orphan-run-1');
    assert.equal(orphan?.status, 'failed');
    assert.match(orphan?.errorMessage ?? '', /restart/i);
  } finally {
    await reopened?.close();
    await ctx?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SpotifyPlugin uses Feb 2026 /me/library, /playlists/:id/items, and /me/playlists endpoints', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: string }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ url, method, body });

    if (url.includes('/playlists/pl-1/items') && method === 'GET') {
      return new Response(
        JSON.stringify({
          items: [
            {
              item: {
                id: 'tr-1',
                type: 'track',
                name: 'Track One',
                duration_ms: 180_000,
                artists: [{ name: 'Artist 1' }],
                album: { name: 'Album 1' },
              },
            },
            {
              item: {
                id: 'ep-1',
                type: 'episode',
                name: 'Podcast Episode',
                duration_ms: 900_000,
              },
            },
          ],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/me/playlists') && method === 'POST') {
      return new Response(
        JSON.stringify({ id: 'new-pl-1', name: 'Migrated', snapshot_id: 'snap-1' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ snapshot_id: 'snap-next' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const plugin = createSpotifyPlugin();
  await plugin.init({
    config: { clientId: 'cid', clientSecret: 'csec' },
    fetchWithLimit: (_accId, fn) => fn(),
    reportRateLimit: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const acct: PluginAccountContext = {
    accountId: 'acc-1',
    pluginId: 'spotify',
    externalUserId: 'user-1',
    credentials: {
      accessToken: 'tok-1',
      refreshToken: 'ref-1',
      expiresAt: Date.now() + 3600_000,
    },
    persistCredentials: async () => {},
  };

  try {
    const ids45 = Array.from({ length: 45 }, (_, i) => `t${i + 1}`);
    await plugin.addTracks(acct, 'liked', true, ids45);
    await plugin.removeTracks(acct, 'liked', true, ['t1', 't2']);

    const tracks = await plugin.getPlaylistTracks(acct, 'pl-1', false);
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.externalId, 'tr-1');

    await plugin.addTracks(acct, 'pl-1', false, ['t1']);
    await plugin.removeTracks(acct, 'pl-1', false, ['t1']);
    const created = await plugin.createPlaylist(acct, 'Migrated');
    assert.equal(created.externalId, 'new-pl-1');

    assert.ok(!requests.some((r) => r.url.includes('/me/tracks')));

    const likedAdds = requests.filter((r) => r.method === 'PUT' && r.url.includes('/v1/me/library'));
    assert.equal(likedAdds.length, 2);
    const uris1 = new URL(likedAdds[0]!.url).searchParams.get('uris')!.split(',');
    const uris2 = new URL(likedAdds[1]!.url).searchParams.get('uris')!.split(',');
    assert.equal(uris1.length, 40);
    assert.equal(uris1[0], 'spotify:track:t1');
    assert.equal(uris2.length, 5);

    const likedDels = requests.filter((r) => r.method === 'DELETE' && r.url.includes('/v1/me/library'));
    assert.equal(likedDels.length, 1);
    assert.equal(
      new URL(likedDels[0]!.url).searchParams.get('uris'),
      'spotify:track:t1,spotify:track:t2'
    );

    const plAdd = requests.find((r) => r.method === 'POST' && r.url.includes('/playlists/pl-1/items'));
    assert.deepEqual(JSON.parse(plAdd!.body!), { uris: ['spotify:track:t1'] });

    const plDel = requests.find((r) => r.method === 'DELETE' && r.url.includes('/playlists/pl-1/items'));
    assert.deepEqual(JSON.parse(plDel!.body!), { items: [{ uri: 'spotify:track:t1' }] });

    assert.ok(requests.some((r) => r.method === 'POST' && r.url.endsWith('/v1/me/playlists')));
  } finally {
    globalThis.fetch = originalFetch;
    await plugin.dispose();
  }
});

test('NeteasePlugin triggers configurable risk-control cooldown with exponential backoff on -462/-460 and resets after success', async () => {
  const originalFetch = globalThis.fetch;
  const reported: Array<{ retryAfterMs?: number; reason?: string }> = [];
  let mode: '462' | '460' | 'ok' = '462';

  globalThis.fetch = (async () => {
    if (mode === '462') {
      return new Response(
        JSON.stringify({ code: -462, message: '检测到您的网络环境存在风险，请稍后再试' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (mode === '460') {
      return new Response(JSON.stringify({ code: -460, message: 'Cheating' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        code: 200,
        result: { songs: [] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const plugin = createNeteasePlugin();
  await plugin.init({
    config: { riskControlCooldownMinutes: '10' },
    fetchWithLimit: (_accId, fn) => fn(),
    reportRateLimit: (retryAfterMs, reason) => reported.push({ retryAfterMs, reason }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const acct: PluginAccountContext = {
    accountId: 'ne-1',
    pluginId: 'netease',
    externalUserId: '100',
    credentials: { cookie: 'MUSIC_U=abc;', csrfToken: '' },
    onCredentialsUpdated: async () => {},
  };

  try {
    // Strike 1 (-462): 10m cooldown
    await assert.rejects(
      () => plugin.searchTracks(acct, 'test'),
      (err: unknown) =>
        err instanceof RateLimitError &&
        err.retryAfterMs === 10 * 60_000 &&
        err.message.includes('code=-462')
    );
    assert.equal(reported.length, 1);
    assert.equal(reported[0]?.retryAfterMs, 10 * 60_000);

    // Strike 2 (-460): doubles to 20m cooldown
    mode = '460';
    await assert.rejects(
      () => plugin.searchTracks(acct, 'test'),
      (err: unknown) =>
        err instanceof RateLimitError &&
        err.retryAfterMs === 20 * 60_000 &&
        err.message.includes('code=-460')
    );
    assert.equal(reported[1]?.retryAfterMs, 20 * 60_000);

    // Successful call resets strikes back to 0
    mode = 'ok';
    const res = await plugin.searchTracks(acct, 'test');
    assert.deepEqual(res, []);

    // Next -462 starts fresh at 10m again
    mode = '462';
    await assert.rejects(
      () => plugin.searchTracks(acct, 'test'),
      (err: unknown) => err instanceof RateLimitError && err.retryAfterMs === 10 * 60_000
    );
  } finally {
    globalThis.fetch = originalFetch;
    await plugin.dispose();
  }
});

test('Two-way sync finishes partial when Netease hits -462 on reverse addTracks, scheduler skips cooldown, and clear-cooldown resumes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-quota-ne462-'));
  let ctx: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    class NeteaseRiskMock extends QuotaMockPlugin {
      public failAddWith462 = true;
      override async addTracks(
        acct: PluginAccountContext,
        playlistId: string,
        isLiked: boolean,
        trackIds: string[]
      ): Promise<void> {
        if (this.failAddWith462) {
          const ms = 30 * 60_000;
          this.ctx!.reportRateLimit(ms, 'Netease risk control code=-462');
          throw new RateLimitError('Netease risk control triggered (code=-462)', ms, 'netease');
        }
        return super.addTracks(acct, playlistId, isLiked, trackIds);
      }
    }

    const neteaseMock = new NeteaseRiskMock('netease', 'Netease');
    const spotifyMock = new QuotaMockPlugin('spotify', 'Spotify');
    const created = await createAuthApp([neteaseMock, spotifyMock], tmpDir);
    ctx = created.ctx;
    const { authHeader } = created;

    await ctx.app.inject({ method: 'POST', url: '/api/plugins/netease/enable', headers: authHeader });
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/spotify/enable', headers: authHeader });

    const neSong: Track = {
      externalId: 'ne-a',
      platform: 'netease',
      title: 'Forward Song',
      artists: ['Artist F'],
      album: 'Album F',
      durationMs: 200_000,
    };
    const spSongForNe: Track = { ...neSong, externalId: 'sp-a', platform: 'spotify' };
    const spOnly: Track = {
      externalId: 'sp-b',
      platform: 'spotify',
      title: 'Reverse Song',
      artists: ['Artist R'],
      album: 'Album R',
      durationMs: 210_000,
    };
    const neMatchForSp: Track = { ...spOnly, externalId: 'ne-b', platform: 'netease' };

    neteaseMock.playlists.set('liked', [neSong]);
    neteaseMock.catalog = [neSong, neMatchForSp];
    spotifyMock.playlists.set('liked', [spOnly]);
    spotifyMock.catalog = [spSongForNe, spOnly];

    const neAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'netease', label: 'NE', cookie: 'ne' },
      })
    ).json() as { account: { id: string } };
    const spAcc = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'spotify', label: 'SP', cookie: 'sp' },
      })
    ).json() as { account: { id: string } };

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Two-Way Risk Rule',
          sourceAccountId: neAcc.account.id,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAcc.account.id,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'two_way',
          scheduleMode: 'auto',
          autoPollMinutes: 1,
        },
      })
    ).json() as { rule: { id: string } };

    // Forward adds Forward Song to Spotify; reverse hits Netease -462 -> finishes partial (preserving forward add!)
    const run = await ctx.syncEngine.runSyncRule(ruleRes.rule.id, { trigger: 'auto' });
    assert.equal(run.status, 'partial');
    assert.equal(run.addedCount, 1);
    assert.match(run.errorMessage ?? '', /-462/);
    assert.ok(ctx.pluginManager.getPausedUntilMs('netease') > Date.now() + 60_000);

    // Auto scheduler skips polling while Netease is in cooldown
    const searchesBefore = neteaseMock.searchQueries.length;
    await ctx.scheduler.tickAutoWatchers();
    assert.equal(neteaseMock.searchQueries.length, searchesBefore);

    // POST /api/plugins/netease/clear-cooldown clears both active and persisted cooldown
    const clearRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/plugins/netease/clear-cooldown',
      headers: authHeader,
    });
    assert.equal(clearRes.statusCode, 200);
    assert.equal(ctx.pluginManager.getPausedUntilMs('netease'), 0);
  } finally {
    await ctx?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
