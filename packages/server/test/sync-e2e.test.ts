import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  AccountProfile,
  MusicPlatformPlugin,
  PlatformId,
  Playlist,
  PluginAccountContext,
  PluginManifest,
  PluginRuntimeContext,
  Track,
} from '@msync/shared';
import { buildApp } from '../src/app.js';

class MockMusicPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest;
  public playlists = new Map<string, Track[]>();
  public catalog: Track[] = [];
  public addCalls: string[][] = [];
  public removeCalls: string[][] = [];

  constructor(id: PlatformId, name: string) {
    this.manifest = {
      id,
      name,
      version: '1.0.0',
      description: `Mock ${name}`,
      ready: true,
      authMethods: ['cookie'],
      defaultRateLimit: {
        requestsPerMinute: 120,
        maxConcurrency: 2,
        minDelayMs: 0,
        jitterMs: 0,
      },
      configSchema: [],
    };
  }

  async init(_ctx: PluginRuntimeContext): Promise<void> {}
  async dispose(): Promise<void> {}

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
    return `${playlistId}:${(this.playlists.get(playlistId) ?? []).length}`;
  }

  async getPlaylistTracks(_acct: PluginAccountContext, playlistId: string): Promise<Track[]> {
    return [...(this.playlists.get(playlistId) ?? [])];
  }

  async searchTracks(_acct: PluginAccountContext, query: string): Promise<Track[]> {
    const q = query.toLowerCase();
    return this.catalog.filter(
      (t) =>
        t.title.toLowerCase().includes(q.split(' ')[0] ?? q) ||
        t.artists.some((a) => q.includes(a.toLowerCase()))
    );
  }

  async addTracks(
    _acct: PluginAccountContext,
    playlistId: string,
    _isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    this.addCalls.push(trackIds);
    const list = this.playlists.get(playlistId) ?? [];
    for (const id of trackIds) {
      const found = this.catalog.find((t) => t.externalId === id);
      if (found && !list.some((x) => x.externalId === id)) {
        list.push(found);
      }
    }
    this.playlists.set(playlistId, list);
  }

  async removeTracks(
    _acct: PluginAccountContext,
    playlistId: string,
    _isLiked: boolean,
    trackIds: string[]
  ): Promise<void> {
    this.removeCalls.push(trackIds);
    const removeSet = new Set(trackIds);
    const list = (this.playlists.get(playlistId) ?? []).filter(
      (t) => !removeSet.has(t.externalId)
    );
    this.playlists.set(playlistId, list);
  }

  async createPlaylist(_acct: PluginAccountContext, name: string): Promise<Playlist> {
    return {
      externalId: 'new-pl',
      platform: this.manifest.id,
      name,
      trackCount: 0,
      isLikedPlaylist: false,
    };
  }
}

test('End-to-end Sync, Pre-Mutation Snapshot, Uncertain Guard, Approval, Restore & Telegram', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-e2e-'));
  const neteaseMock = new MockMusicPlugin('netease', 'Netease Cloud Music');
  const spotifyMock = new MockMusicPlugin('spotify', 'Spotify');

  // Source Netease tracks: 1 confident match + 1 uncertain (Live version mismatch)
  neteaseMock.playlists.set('liked', [
    {
      externalId: 'ne-1',
      platform: 'netease',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269000,
    },
    {
      externalId: 'ne-2',
      platform: 'netease',
      title: '稻香',
      artists: ['周杰伦'],
      album: '魔杰座',
      durationMs: 223000,
    },
  ]);

  // Destination Spotify starts with 1 existing track
  const initialSpTrack: Track = {
    externalId: 'sp-existing',
    platform: 'spotify',
    title: 'Existing Track',
    artists: ['Someone'],
    album: 'Some Album',
    durationMs: 180000,
  };
  spotifyMock.playlists.set('liked', [initialSpTrack]);
  spotifyMock.catalog = [
    {
      externalId: 'sp-1',
      platform: 'spotify',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269500,
    },
    {
      externalId: 'sp-2-live',
      platform: 'spotify',
      title: '稻香 (Live)',
      artists: ['周杰伦'],
      album: '魔杰座演唱会',
      durationMs: 224000,
    },
  ];

  // Intercept Telegram fetch calls
  const telegramPayloads: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      telegramPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const ctx = await buildApp({
    dataDir: tmpDir,
    plugins: [neteaseMock, spotifyMock],
    enableScheduler: false,
    serveStatic: false,
  });

  try {
    // 1. Unauthenticated request is rejected
    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/plugins' });
    assert.equal(unauth.statusCode, 401);

    // 2. Setup single admin user
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password123' },
    });
    assert.equal(setupRes.statusCode, 200);
    const { token } = setupRes.json() as { token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    // 3. Configure Telegram notification channel
    const tgRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/notifications/telegram',
      headers: authHeader,
      payload: {
        enabled: true,
        config: { botToken: '12345:TEST_TOKEN', chatId: '99999' },
      },
    });
    assert.equal(tgRes.statusCode, 200);

    // 4. Plugins start disabled; connecting account before enable fails with 403
    const earlyAcct = await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: authHeader,
      payload: { pluginId: 'netease', label: 'NE', cookie: 'ne1' },
    });
    assert.equal(earlyAcct.statusCode, 403);

    // 5. Enable both plugins and connect accounts
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/netease/enable', headers: authHeader });
    await ctx.app.inject({ method: 'POST', url: '/api/plugins/spotify/enable', headers: authHeader });

    const neAcct = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'netease', label: 'My Netease', cookie: 'ne1' },
      })
    ).json() as { account: { id: string } };

    const spAcct = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: authHeader,
        payload: { pluginId: 'spotify', label: 'My Spotify', cookie: 'sp1' },
      })
    ).json() as { account: { id: string } };

    // 6. Create add-only one-way sync rule
    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'NE Liked -> SP Liked',
          sourceAccountId: neAcct.account.id,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAcct.account.id,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          scheduleMode: 'manual',
          allowDeletions: false,
        },
      })
    ).json() as { rule: { id: string } };

    // 7. Run sync!
    const runRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(runRes.statusCode, 200);
    const { run } = runRes.json() as {
      run: {
        addedCount: number;
        removedCount: number;
        uncertainCount: number;
        snapshotIds: string[];
      };
    };

    // Only confident track 'sp-1' should be added; 'sp-2-live' MUST be held back; existing track kept
    assert.equal(run.addedCount, 1);
    assert.equal(run.removedCount, 0);
    assert.equal(run.uncertainCount, 1);
    assert.equal(run.snapshotIds.length, 1);
    assert.deepEqual(
      spotifyMock.playlists.get('liked')?.map((t) => t.externalId),
      ['sp-existing', 'sp-1']
    );

    // Telegram notifications dispatched (sync_completed + uncertain_matches)
    assert.ok(telegramPayloads.length >= 2);

    // 8. Pre-mutation snapshot captured the exact pre-sync track list ([sp-existing])
    const snapRes = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/snapshots/${run.snapshotIds[0]}`,
        headers: authHeader,
      })
    ).json() as { snapshot: { trackCount: number; tracks: Track[] } };
    assert.equal(snapRes.snapshot.trackCount, 1);
    assert.equal(snapRes.snapshot.tracks[0]?.externalId, 'sp-existing');

    // 9. Verify Song Grid shows 1 synced and 1 uncertain, then manually approve uncertain item
    const uncertainGrid = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/songs?status=uncertain',
        headers: authHeader,
      })
    ).json() as { items: Array<{ id: string; sourceTitle: string }> };
    assert.equal(uncertainGrid.items.length, 1);
    assert.equal(uncertainGrid.items[0]?.sourceTitle, '稻香');

    const approveRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/songs/${uncertainGrid.items[0]!.id}/approve`,
      headers: authHeader,
      payload: { destTrack: spotifyMock.catalog[1], syncNow: true },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.deepEqual(
      spotifyMock.playlists.get('liked')?.map((t) => t.externalId),
      ['sp-existing', 'sp-1', 'sp-2-live']
    );

    // 10. Restore the initial pre-sync snapshot -> reverts destination back to [sp-existing]
    const restoreRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/snapshots/${run.snapshotIds[0]}/restore`,
      headers: authHeader,
    });
    assert.equal(restoreRes.statusCode, 200);
    assert.deepEqual(
      spotifyMock.playlists.get('liked')?.map((t) => t.externalId),
      ['sp-existing']
    );

    // 11. Verify snapshot failure aborts any destination write
    const origCreateSnap = ctx.snapshotManager.createSnapshot.bind(ctx.snapshotManager);
    ctx.snapshotManager.createSnapshot = () => {
      throw new Error('Simulated disk full');
    };
    const beforeCalls = spotifyMock.addCalls.length;
    const failedRun = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/sync-rules/${ruleRes.rule.id}/run`,
        headers: authHeader,
        payload: { dryRun: false },
      })
    ).json() as { run: { status: string } };
    assert.equal(failedRun.run.status, 'failed');
    assert.equal(spotifyMock.addCalls.length, beforeCalls);
    ctx.snapshotManager.createSnapshot = origCreateSnap;
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
