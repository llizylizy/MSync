import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { openDatabase } from '../src/db/database.js';

class CountingMockPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest;
  public playlists = new Map<string, Track[]>();
  public playlistVersions = new Map<string, number>();
  public catalog: Track[] = [];
  public calls = {
    listPlaylists: 0,
    getPlaylistFingerprint: 0,
    getPlaylistTracks: 0,
    searchTracks: [] as string[],
    addTracks: 0,
    removeTracks: 0,
  };

  constructor(id: PlatformId, name: string) {
    this.manifest = {
      id,
      name,
      version: '1.0.0',
      description: `Counting Mock ${name}`,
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
    this.calls.listPlaylists += 1;
    const out: Playlist[] = [
      {
        externalId: 'liked',
        platform: this.manifest.id,
        name: 'Liked Songs',
        trackCount: (this.playlists.get('liked') ?? []).length,
        isLikedPlaylist: true,
      },
    ];
    for (const [id, tracks] of this.playlists.entries()) {
      if (id === 'liked') continue;
      out.push({
        externalId: id,
        platform: this.manifest.id,
        name: id,
        trackCount: tracks.length,
        isLikedPlaylist: false,
      });
    }
    return out;
  }

  async getPlaylistFingerprint(_acct: PluginAccountContext, playlistId: string): Promise<string> {
    this.calls.getPlaylistFingerprint += 1;
    const ver = this.playlistVersions.get(playlistId) ?? 1;
    return `${playlistId}:v${ver}:${(this.playlists.get(playlistId) ?? []).length}`;
  }

  async getPlaylistTracks(_acct: PluginAccountContext, playlistId: string): Promise<Track[]> {
    this.calls.getPlaylistTracks += 1;
    return [...(this.playlists.get(playlistId) ?? [])];
  }

  async searchTracks(_acct: PluginAccountContext, query: string): Promise<Track[]> {
    this.calls.searchTracks.push(query);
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
    this.calls.addTracks += 1;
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
    this.calls.removeTracks += 1;
    const removeSet = new Set(trackIds);
    const list = (this.playlists.get(playlistId) ?? []).filter(
      (t) => !removeSet.has(t.externalId)
    );
    this.playlists.set(playlistId, list);
    this.playlistVersions.set(playlistId, (this.playlistVersions.get(playlistId) ?? 1) + 1);
  }

  async createPlaylist(_acct: PluginAccountContext, name: string): Promise<Playlist> {
    this.playlists.set(name, []);
    return {
      externalId: `pl-${name}`,
      platform: this.manifest.id,
      name,
      trackCount: 0,
      isLikedPlaylist: false,
    };
  }
}

async function setupWithTwoPlugins() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-cache-'));
  const neteaseMock = new CountingMockPlugin('netease', 'Netease Cloud Music');
  const spotifyMock = new CountingMockPlugin('spotify', 'Spotify');
  const ctx = await buildApp({
    dataDir: tmpDir,
    plugins: [neteaseMock, spotifyMock],
    enableScheduler: false,
    serveStatic: false,
  });

  const setupRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { username: 'admin', password: 'password123' },
  });
  const { token } = setupRes.json() as { token: string };
  const authHeader = { Authorization: `Bearer ${token}` };

  await ctx.app.inject({ method: 'POST', url: '/api/plugins/netease/enable', headers: authHeader });
  await ctx.app.inject({ method: 'POST', url: '/api/plugins/spotify/enable', headers: authHeader });

  const neAcct = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: authHeader,
      payload: { pluginId: 'netease', label: 'NE', cookie: 'ne1' },
    })
  ).json() as { account: { id: string } };

  const spAcct = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: authHeader,
      payload: { pluginId: 'spotify', label: 'SP', cookie: 'sp1' },
    })
  ).json() as { account: { id: string } };

  return {
    tmpDir,
    ctx,
    authHeader,
    neteaseMock,
    spotifyMock,
    neAccountId: neAcct.account.id,
    spAccountId: spAcct.account.id,
  };
}

test('playlist list cache hits on repeat GET, bypasses on ?refresh=1, and invalidates on POST', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, neAccountId } = await setupWithTwoPlugins();
  try {
    const r1 = await ctx.app.inject({
      method: 'GET',
      url: `/api/accounts/${neAccountId}/playlists`,
      headers: authHeader,
    });
    assert.equal(r1.statusCode, 200);
    assert.equal(neteaseMock.calls.listPlaylists, 1);

    const r2 = await ctx.app.inject({
      method: 'GET',
      url: `/api/accounts/${neAccountId}/playlists`,
      headers: authHeader,
    });
    assert.equal(r2.statusCode, 200);
    assert.equal(neteaseMock.calls.listPlaylists, 1);

    const r3 = await ctx.app.inject({
      method: 'GET',
      url: `/api/accounts/${neAccountId}/playlists?refresh=1`,
      headers: authHeader,
    });
    assert.equal(r3.statusCode, 200);
    assert.equal(neteaseMock.calls.listPlaylists, 2);

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/accounts/${neAccountId}/playlists`,
      headers: authHeader,
      payload: { name: 'Fresh' },
    });
    assert.equal(createRes.statusCode, 200);

    const r4 = await ctx.app.inject({
      method: 'GET',
      url: `/api/accounts/${neAccountId}/playlists`,
      headers: authHeader,
    });
    assert.equal(r4.statusCode, 200);
    assert.equal(neteaseMock.calls.listPlaylists, 3);
    assert.ok(
      (r4.json() as { playlists: Playlist[] }).playlists.some((p) => p.name === 'Fresh')
    );
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('playlist_tracks_cache avoids refetching unchanged playlists and invalidates on fingerprint change', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupWithTwoPlugins();
  try {
    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-1',
        platform: 'netease',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269000,
      },
    ]);
    spotifyMock.playlists.set('liked', []);
    spotifyMock.catalog = [
      {
        externalId: 'sp-1',
        platform: 'spotify',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269500,
      },
    ];

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Cache Test Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
        },
      })
    ).json() as { rule: { id: string } };

    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(neteaseMock.calls.getPlaylistTracks, 1);
    assert.equal(spotifyMock.calls.getPlaylistTracks, 1);

    // Second run with unchanged fingerprints: 0 getPlaylistTracks calls on both sides
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(neteaseMock.calls.getPlaylistTracks, 1);
    assert.equal(spotifyMock.calls.getPlaylistTracks, 1);

    // Bump source playlist version -> only source refetches
    neteaseMock.playlistVersions.set('liked', 2);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(neteaseMock.calls.getPlaylistTracks, 2);
    assert.equal(spotifyMock.calls.getPlaylistTracks, 1);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('match result cache covers confident/uncertain/unmatched, retry bypasses, and two-way sync reuses playlists & reverse mappings', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupWithTwoPlugins();
  try {
    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-1',
        platform: 'netease',
        title: 'Shape of You',
        artists: ['Ed Sheeran'],
        album: 'Divide',
        durationMs: 233000,
      },
      {
        externalId: 'ne-2',
        platform: 'netease',
        title: '稻香',
        artists: ['周杰伦'],
        album: '魔杰座',
        durationMs: 223000,
      },
      {
        externalId: 'ne-3',
        platform: 'netease',
        title: 'Unmatched Song XYZ',
        artists: ['Nobody'],
        album: 'None',
        durationMs: 200000,
      },
    ]);
    spotifyMock.playlists.set('liked', []);
    spotifyMock.catalog = [
      {
        externalId: 'sp-1',
        platform: 'spotify',
        title: 'Shape of You',
        artists: ['Ed Sheeran'],
        album: 'Divide',
        durationMs: 233500,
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
    // Reverse leg needs neteaseMock.catalog to have ne-1 if searched, but reverse mapping should prevent search
    neteaseMock.catalog = [];

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Two Way Cache Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'two_way',
        },
      })
    ).json() as { rule: { id: string } };

    // First two-way run
    const run1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(run1.statusCode, 200);

    // Mixed-case "Shape of You" + "Ed Sheeran" must not fire duplicate normalized search query
    const shapeQueries = spotifyMock.calls.searchTracks.filter((q) =>
      q.toLowerCase().includes('shape of you')
    );
    assert.equal(shapeQueries.length, 1);

    // Reverse leg must reuse per-run playlist cache (only 1 getPlaylistTracks each) and reverse confident mapping (0 searchTracks on netease)
    assert.equal(neteaseMock.calls.getPlaylistTracks, 1);
    assert.equal(spotifyMock.calls.getPlaylistTracks, 1);
    assert.equal(neteaseMock.calls.searchTracks.length, 0);

    // Clear track_search_cache completely to prove track_mappings alone prevents re-searching
    ctx.db.exec('DELETE FROM track_search_cache;');
    const spSearchesBeforeRun2 = spotifyMock.calls.searchTracks.length;

    const run2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(run2.statusCode, 200);
    assert.equal(spotifyMock.calls.searchTracks.length, spSearchesBeforeRun2);
    assert.equal(neteaseMock.calls.searchTracks.length, 0);

    // Now add the missing studio track to Spotify catalog and verify /api/songs/:id/retry bypasses negative cache and updates track_mappings
    spotifyMock.catalog.push({
      externalId: 'sp-3-studio',
      platform: 'spotify',
      title: 'Unmatched Song XYZ',
      artists: ['Nobody'],
      album: 'None',
      durationMs: 200000,
    });
    const unmatchedGrid = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/songs?status=unmatched',
        headers: authHeader,
      })
    ).json() as { items: Array<{ id: string }> };
    assert.equal(unmatchedGrid.items.length, 1);

    const retryRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/songs/${unmatchedGrid.items[0]!.id}/retry`,
      headers: authHeader,
    });
    assert.equal(retryRes.statusCode, 200);
    assert.equal((retryRes.json() as { status: string }).status, 'pending');
    assert.ok(spotifyMock.calls.searchTracks.length > spSearchesBeforeRun2);

    const mappingRow = ctx.db
      .prepare(
        `SELECT status, dest_track_id FROM track_mappings
         WHERE source_platform = 'netease' AND source_track_id = 'ne-3' AND dest_platform = 'spotify'`
      )
      .get() as { status: string; dest_track_id: string };
    assert.equal(mappingRow.status, 'confident');
    assert.equal(mappingRow.dest_track_id, 'sp-3-studio');
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openDatabase migrates legacy track_mappings without losing rows', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-migrate-'));
  const dbPath = path.join(tmpDir, 'legacy.db');
  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE track_mappings (
        source_platform TEXT NOT NULL,
        source_track_id TEXT NOT NULL,
        dest_platform TEXT NOT NULL,
        dest_track_id TEXT,
        dest_track_json TEXT,
        status TEXT NOT NULL,
        confidence_score REAL,
        verified_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(source_platform, source_track_id, dest_platform)
      );
      INSERT INTO track_mappings VALUES (
        'netease', '123', 'spotify', 'sp-123', '{"externalId":"sp-123"}', 'confident', 0.99, 'user', '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const migrated = openDatabase(dbPath);
    const cols = new Set(
      (migrated.prepare('PRAGMA table_info(track_mappings)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    assert.ok(cols.has('match_reason'));
    assert.ok(cols.has('candidates_json'));
    assert.ok(cols.has('ai_candidates_hash'));
    assert.ok(cols.has('expires_at'));

    const row = migrated
      .prepare(
        `SELECT dest_track_id, verified_by, match_reason FROM track_mappings
         WHERE source_platform = 'netease' AND source_track_id = '123'`
      )
      .get() as { dest_track_id: string; verified_by: string; match_reason: string | null };
    assert.equal(row.dest_track_id, 'sp-123');
    assert.equal(row.verified_by, 'user');
    assert.equal(row.match_reason, null);
    migrated.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
