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
import {
  AI_MATCH_SYSTEM_PROMPT,
  suggestMatchesWithAi,
  type AiMatchUsageStats,
} from '../src/matching/ai-matcher.js';
import { matchTrack } from '../src/matching/matcher.js';

class MockPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest;
  public playlists = new Map<string, Track[]>();
  public versions = new Map<string, number>();
  public catalog: Track[] = [];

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
    return { externalUserId: acct.externalUserId, displayName: acct.externalUserId };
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
    return `${playlistId}:${this.versions.get(playlistId) ?? 1}:${(this.playlists.get(playlistId) ?? []).length}`;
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
    const list = this.playlists.get(playlistId) ?? [];
    for (const id of trackIds) {
      const found = this.catalog.find((t) => t.externalId === id);
      if (found && !list.some((x) => x.externalId === id)) list.push(found);
    }
    this.playlists.set(playlistId, list);
    this.versions.set(playlistId, (this.versions.get(playlistId) ?? 1) + 1);
  }
  async removeTracks(): Promise<void> {}
  async createPlaylist(_acct: PluginAccountContext, name: string): Promise<Playlist> {
    return { externalId: name, platform: this.manifest.id, name, trackCount: 0, isLikedPlaylist: false };
  }
}

async function setupEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-ai-'));
  const neteaseMock = new MockPlugin('netease', 'Netease');
  const spotifyMock = new MockPlugin('spotify', 'Spotify');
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

test('matchTrack respects custom attributes including releaseDate and neutral missing releaseDate', () => {
  const src: Track = {
    externalId: 's1',
    platform: 'netease',
    title: 'Blue Sky',
    artists: ['Artist A'],
    album: 'Original Album',
    durationMs: 210000,
    releaseDate: '2020-05-01',
  };
  const sameYear: Track = {
    externalId: 'c1',
    platform: 'spotify',
    title: 'Blue Sky',
    artists: ['Artist A'],
    album: 'Compilation',
    durationMs: 210200,
    releaseDate: '2020-05-01',
  };
  const wrongYear: Track = {
    externalId: 'c2',
    platform: 'spotify',
    title: 'Blue Sky',
    artists: ['Artist A'],
    album: 'Compilation',
    durationMs: 210200,
    releaseDate: '2005-01-01',
  };

  // Without album attribute, releaseDate differentiates sameYear (confident) from wrongYear (uncertain)
  const r1 = matchTrack(src, [sameYear], { attributes: ['title', 'artist', 'releaseDate'] });
  const r2 = matchTrack(src, [wrongYear], { attributes: ['title', 'artist', 'releaseDate'] });
  assert.equal(r1.status, 'confident');
  assert.equal(r1.bestMatch?.score.releaseDateScore, 1);
  assert.equal(r2.status, 'uncertain');
  assert.equal(r2.bestMatch?.score.releaseDateScore, 0);

  // Missing releaseDate on candidate is neutral and does not penalize
  const noDate: Track = {
    externalId: 'c3',
    platform: 'spotify',
    title: 'Blue Sky',
    artists: ['Artist A'],
    album: 'Original Album',
    durationMs: 210200,
  };
  const r3 = matchTrack(src, [noDate], { attributes: ['title', 'artist', 'album', 'releaseDate'] });
  assert.equal(r3.status, 'confident');
  assert.equal(r3.bestMatch?.score.releaseDateScore, undefined);
});

test('syncExisting=false baselines existing tracks and only syncs future additions', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupEnv();
  try {
    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-old',
        platform: 'netease',
        title: 'Old Song',
        artists: ['Artist 1'],
        album: 'Album 1',
        durationMs: 200000,
      },
    ]);
    spotifyMock.playlists.set('liked', []);
    spotifyMock.catalog = [
      {
        externalId: 'sp-old',
        platform: 'spotify',
        title: 'Old Song',
        artists: ['Artist 1'],
        album: 'Album 1',
        durationMs: 200000,
      },
      {
        externalId: 'sp-new',
        platform: 'spotify',
        title: 'New Song',
        artists: ['Artist 2'],
        album: 'Album 2',
        durationMs: 220000,
      },
    ];

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'New Only Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          syncExisting: false,
        },
      })
    ).json() as { rule: { id: string } };

    // Run 1 captures baseline -> 0 added
    const run1 = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/sync-rules/${ruleRes.rule.id}/run`,
        headers: authHeader,
        payload: { dryRun: false },
      })
    ).json() as { run: { addedCount: number } };
    assert.equal(run1.run.addedCount, 0);
    assert.deepEqual(spotifyMock.playlists.get('liked'), []);

    // Add a new track to source -> Run 2 syncs only New Song
    neteaseMock.playlists.get('liked')!.push({
      externalId: 'ne-new',
      platform: 'netease',
      title: 'New Song',
      artists: ['Artist 2'],
      album: 'Album 2',
      durationMs: 220000,
    });
    neteaseMock.versions.set('liked', 2);

    const run2 = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/sync-rules/${ruleRes.rule.id}/run`,
        headers: authHeader,
        payload: { dryRun: false },
      })
    ).json() as { run: { addedCount: number } };
    assert.equal(run2.run.addedCount, 1);
    assert.deepEqual(
      spotifyMock.playlists.get('liked')?.map((t) => t.externalId),
      ['sp-new']
    );
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cloud LLM match/uncertain/skip, hallucination guard, caching, notification filter, and manual review override', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupEnv();

  const originalFetch = globalThis.fetch;
  let aiCalls = 0;
  const tgMessages: Array<{ text: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      tgMessages.push(JSON.parse(String(init?.body ?? '{}')) as { text: string });
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://ai.example.test/')) {
      aiCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      assert.equal(body.messages?.[0]?.content, AI_MATCH_SYSTEM_PROMPT);
      const userPayload = JSON.parse(String(body.messages?.[1]?.content ?? '{}')) as {
        attrs?: string[];
        items?: Array<{ i: number; s: { t: string }; c: Array<{ c: number; t: string }> }>;
      };
      assert.deepEqual(userPayload.attrs, ['album', 'artist', 'title']);
      // Empty-candidate track ("Unknown Exclusive Track") must be skipped locally, not sent to LLM
      assert.equal(userPayload.items?.length, 3);

      const results = (userPayload.items ?? []).map((item) => {
        if (item.s.t === '稻香') {
          const liveCand = item.c.find((x) => x.t === '稻香 (Live)');
          return {
            i: item.i,
            decision: 'match',
            c: liveCand ? liveCand.c : null,
            reason: 'Same performance recording',
          };
        }
        if (item.s.t === '晴天') {
          const cand = item.c.find((x) => x.t === '晴天');
          return {
            i: item.i,
            decision: 'uncertain',
            c: cand ? cand.c : null,
            reason: 'Duration differs slightly',
          };
        }
        return {
          i: item.i,
          decision: 'match',
          c: 999,
          reason: 'Hallucinated index',
        };
      });

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ results }) } }],
          usage: {
            prompt_tokens: 1800,
            prompt_cache_hit_tokens: 1152,
            completion_tokens: 140,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // Configure Telegram & Cloud AI
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/notifications/telegram',
      headers: authHeader,
      payload: {
        enabled: true,
        config: { botToken: '123:ABC', chatId: '999' },
      },
    });
    const aiSave = await ctx.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      headers: authHeader,
      payload: {
        baseUrl: 'https://ai.example.test/v1',
        apiKey: 'sk-test-12345678',
        model: 'gpt-4o-mini',
      },
    });
    assert.equal(aiSave.statusCode, 200);
    assert.equal((aiSave.json() as { ai: { configured: boolean } }).ai.configured, true);

    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-ai-match',
        platform: 'netease',
        title: '稻香',
        artists: ['周杰伦'],
        album: '魔杰座',
        durationMs: 223000,
      },
      {
        externalId: 'ne-ai-uncertain',
        platform: 'netease',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269000,
      },
      {
        externalId: 'ne-ai-skip',
        platform: 'netease',
        title: 'Unknown Exclusive Track',
        artists: ['Indie'],
        album: 'None',
        durationMs: 180000,
      },
      {
        externalId: 'ne-ai-hallucinated',
        platform: 'netease',
        title: '夜曲',
        artists: ['周杰伦'],
        album: '十一月的萧邦',
        durationMs: 226000,
      },
    ]);
    spotifyMock.playlists.set('liked', []);
    spotifyMock.catalog = [
      {
        externalId: 'sp-live-match',
        platform: 'spotify',
        title: '稻香 (Live)',
        artists: ['周杰伦'],
        album: '演唱会',
        durationMs: 224000,
      },
      {
        externalId: 'sp-uncertain',
        platform: 'spotify',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 285000, // >5s diff -> uncertain
      },
      {
        externalId: 'sp-yequ',
        platform: 'spotify',
        title: '夜曲',
        artists: ['周杰伦'],
        album: '十一月的萧邦',
        durationMs: 240000, // >5s diff -> uncertain
      },
    ];

    // Rule enables AI match and only subscribes to uncertain_matches notification (skips sync_completed)
    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'AI Sync Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          aiMatchEnabled: true,
          notifyEvents: ['uncertain_matches', 'sync_failed'],
        },
      })
    ).json() as { rule: { id: string } };

    const run1 = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/sync-rules/${ruleRes.rule.id}/run`,
        headers: authHeader,
        payload: { dryRun: false },
      })
    ).json() as { run: { addedCount: number; uncertainCount: number; unmatchedCount: number } };

    assert.equal(aiCalls, 1);
    assert.equal(run1.run.addedCount, 1);
    assert.deepEqual(
      spotifyMock.playlists.get('liked')?.map((t) => t.externalId),
      ['sp-live-match']
    );
    // Hallucinated candidateId must NOT be added; total review = 3 (uncertain + skip + downgraded hallucinated)
    assert.equal(run1.run.uncertainCount + run1.run.unmatchedCount, 3);

    // Only uncertain_matches notification sent (sync_completed was muted on this rule), and includes AI suggestions
    assert.equal(tgMessages.length, 1);
    assert.ok(tgMessages[0]!.text.includes('AI: Skip'));
    assert.ok(tgMessages[0]!.text.includes('Unknown Exclusive Track'));

    // status=review returns all 3 unresolved items (including AI-suggested skip)
    const reviewRes = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/songs?status=review',
        headers: authHeader,
      })
    ).json() as {
      items: Array<{ id: string; sourceTrackId: string; aiSuggestion?: { decision: string } | null }>;
      counts: Record<string, number>;
    };
    assert.equal(reviewRes.items.length, 3);
    assert.equal(reviewRes.counts.review, 3);
    const skipRow = reviewRes.items.find((i) => i.sourceTrackId === 'ne-ai-skip');
    assert.equal(skipRow?.aiSuggestion?.decision, 'skip');

    // Second run must reuse cached AI results -> 0 new LLM calls and 0 new notifications on no-change sync
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(aiCalls, 1);
    assert.equal(tgMessages.length, 1);

    // User can manually override AI-skipped track via approve or skip
    const approveSkipped = await ctx.app.inject({
      method: 'POST',
      url: `/api/songs/${skipRow!.id}/approve`,
      headers: authHeader,
      payload: { destTrack: spotifyMock.catalog[2], syncNow: true },
    });
    assert.equal(approveSkipped.statusCode, 200);
    assert.ok(
      spotifyMock.playlists.get('liked')?.some((t) => t.externalId === 'sp-yequ')
    );
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openDatabase migrates legacy sync_rules and song_sync_items without losing data', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msync-mig2-'));
  const dbPath = path.join(tmpDir, 'legacy2.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sync_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        source_account_id TEXT NOT NULL,
        source_target_type TEXT NOT NULL,
        source_target_id TEXT NOT NULL,
        source_target_name TEXT NOT NULL,
        dest_account_id TEXT NOT NULL,
        dest_target_type TEXT NOT NULL,
        dest_target_id TEXT NOT NULL,
        dest_target_name TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'one_way',
        schedule_mode TEXT NOT NULL DEFAULT 'manual',
        cron_expression TEXT,
        auto_poll_minutes INTEGER NOT NULL DEFAULT 15,
        allow_deletions INTEGER NOT NULL DEFAULT 0,
        max_delete_ratio REAL NOT NULL DEFAULT 0.2,
        last_source_fingerprint TEXT,
        last_dest_fingerprint TEXT,
        last_run_at TEXT,
        last_status TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sync_rules (
        id, name, enabled, source_account_id, source_target_type, source_target_id, source_target_name,
        dest_account_id, dest_target_type, dest_target_id, dest_target_name,
        created_at, updated_at
      ) VALUES (
        'r1', 'Legacy Rule', 1, 'a1', 'liked', 'liked', 'Liked', 'a2', 'liked', 'liked', 'Liked',
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
      );
    `);
    legacy.close();

    const db = openDatabase(dbPath);
    const row = db
      .prepare('SELECT name, sync_existing, ai_match_enabled, match_attributes_json FROM sync_rules WHERE id = ?')
      .get('r1') as {
      name: string;
      sync_existing: number;
      ai_match_enabled: number;
      match_attributes_json: string;
    };
    assert.equal(row.name, 'Legacy Rule');
    assert.equal(row.sync_existing, 1);
    assert.equal(row.ai_match_enabled, 0);
    assert.deepEqual(JSON.parse(row.match_attributes_json), ['title', 'artist', 'album']);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PUT /api/sync-rules/:id updates rule config, resets baseline on target change, and suppresses no-change notifications', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupEnv();

  const originalFetch = globalThis.fetch;
  const tgMessages: Array<{ text: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      tgMessages.push(JSON.parse(String(init?.body ?? '{}')) as { text: string });
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/notifications/telegram',
      headers: authHeader,
      payload: { enabled: true, config: { botToken: '123:ABC', chatId: '999' } },
    });

    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-1',
        platform: 'netease',
        title: 'Track One',
        artists: ['Artist A'],
        album: 'Album A',
        durationMs: 200000,
      },
    ]);
    neteaseMock.playlists.set('pl-2', []);
    spotifyMock.playlists.set('liked', []);
    spotifyMock.catalog = [
      {
        externalId: 'sp-1',
        platform: 'spotify',
        title: 'Track One',
        artists: ['Artist A'],
        album: 'Album A',
        durationMs: 200000,
      },
    ];

    const created = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Initial Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          syncExisting: false,
        },
      })
    ).json() as { rule: { id: string } };

    // First run with syncExisting=false baselines Track One -> 0 changes -> 0 notifications
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${created.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(tgMessages.length, 0);

    // Reconfigure existing rule via PUT: enable syncExisting, two_way, aiMatchEnabled, releaseDate
    const updatedRes = await ctx.app.inject({
      method: 'PUT',
      url: `/api/sync-rules/${created.rule.id}`,
      headers: authHeader,
      payload: {
        name: 'Updated Rule',
        direction: 'two_way',
        syncExisting: true,
        scheduleMode: 'auto',
        autoPollMinutes: 10,
        matchAttributes: ['title', 'artist', 'releaseDate'],
        aiMatchEnabled: true,
      },
    });
    assert.equal(updatedRes.statusCode, 200);
    const updated = (updatedRes.json() as {
      rule: {
        name: string;
        direction: string;
        syncExisting: boolean;
        scheduleMode: string;
        autoPollMinutes: number;
        matchAttributes: string[];
        aiMatchEnabled: boolean;
      };
    }).rule;
    assert.equal(updated.name, 'Updated Rule');
    assert.equal(updated.direction, 'two_way');
    assert.equal(updated.syncExisting, true);
    assert.equal(updated.scheduleMode, 'auto');
    assert.equal(updated.autoPollMinutes, 10);
    assert.deepEqual(updated.matchAttributes, ['title', 'artist', 'releaseDate']);
    assert.equal(updated.aiMatchEnabled, true);

    // Run after enabling syncExisting=true -> adds Track One -> 1 notification sent
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${created.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(tgMessages.length, 1);

    // Subsequent no-change run -> 0 additional notifications
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${created.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(tgMessages.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('suggestMatchesWithAi uses static prefix, skips empty candidates locally, warms cache before concurrent batches, and reports usage', async () => {
  assert.ok(AI_MATCH_SYSTEM_PROMPT.length >= 3800);

  const originalFetch = globalThis.fetch;
  const systemPromptsSeen: string[] = [];
  const attrsSeen: string[][] = [];
  const callTrace: string[] = [];
  let inFlight = 0;
  let maxConcurrentAfterWarm = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    systemPromptsSeen.push(body.messages?.[0]?.content ?? '');
    const userPayload = JSON.parse(String(body.messages?.[1]?.content ?? '{}')) as {
      attrs?: string[];
      items?: Array<{ i: number; c: Array<{ c: number }> }>;
    };
    attrsSeen.push(userPayload.attrs ?? []);

    const batchNum = callTrace.filter((e) => e.startsWith('start:')).length;
    callTrace.push(`start:${batchNum}`);
    inFlight += 1;
    if (batchNum > 0) {
      maxConcurrentAfterWarm = Math.max(maxConcurrentAfterWarm, inFlight);
    }
    await new Promise((r) => setTimeout(r, batchNum === 0 ? 15 : 25));
    inFlight -= 1;
    callTrace.push(`end:${batchNum}`);

    const results = (userPayload.items ?? []).map((item) => ({
      i: item.i,
      decision: 'match',
      c: item.c[0]?.c ?? null,
      reason: 'ok',
    }));

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ results }) } }],
        usage: {
          prompt_tokens: 1500,
          prompt_tokens_details: { cached_tokens: batchNum === 0 ? 0 : 1024 },
          completion_tokens: 100,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const cfg = { baseUrl: 'https://ai.example.test/v1', apiKey: 'sk-test', model: 'deepseek-chat' };

    // 1. All-empty-candidate input must make 0 HTTP calls
    let emptyStats: AiMatchUsageStats | undefined;
    const emptyRes = await suggestMatchesWithAi(
      cfg,
      [
        {
          key: 'empty-1',
          sourceTrack: {
            externalId: 'e1',
            platform: 'netease',
            title: 'No Cand',
            artists: ['A'],
            album: 'Al',
            durationMs: 200000,
          },
          candidates: [],
        },
      ],
      ['title', 'artist'],
      { onStats: (s) => { emptyStats = s; } }
    );
    assert.equal(callTrace.length, 0);
    assert.equal(emptyRes.get('empty-1')?.decision, 'skip');
    assert.equal(emptyRes.get('empty-1')?.model, 'local');
    assert.equal(emptyStats?.skippedEmptyItems, 1);
    assert.equal(emptyStats?.batches, 0);

    // 2. 45 items with candidates (3 batches of 20, 20, 5) + 3 empty-candidate items
    const makeTrack = (id: string): Track => ({
      externalId: id,
      platform: 'netease',
      title: `Track ${id}`,
      artists: ['Artist'],
      album: 'Album',
      durationMs: 200000,
    });
    const makeCand = (id: string) => ({
      track: { ...makeTrack(`sp-${id}`), platform: 'spotify' as const },
      score: {
        composite: 0.78,
        titleScore: 0.85,
        artistScore: 0.9,
        albumScore: 0.7,
        durationScore: 1,
        durationDiffMs: 500,
        isrcMatch: false,
        versionConflict: false,
        reason: 'test',
      },
    });
    const batchItems = [
      ...Array.from({ length: 45 }, (_, idx) => ({
        key: `k-${idx}`,
        sourceTrack: makeTrack(`s-${idx}`),
        candidates: [makeCand(`s-${idx}`)],
      })),
      ...Array.from({ length: 3 }, (_, idx) => ({
        key: `empty-extra-${idx}`,
        sourceTrack: makeTrack(`se-${idx}`),
        candidates: [],
      })),
    ];

    let stats: AiMatchUsageStats | undefined;
    const out = await suggestMatchesWithAi(cfg, batchItems, ['releaseDate', 'title', 'artist'], {
      onStats: (s) => {
        stats = s;
      },
    });

    assert.equal(out.size, 48);
    assert.equal(stats?.batches, 3);
    assert.equal(stats?.evaluatedItems, 45);
    assert.equal(stats?.skippedEmptyItems, 3);
    assert.equal(stats?.promptTokens, 4500);
    assert.equal(stats?.cachedPromptTokens, 2048);
    assert.equal(stats?.completionTokens, 300);

    // Batch 0 warmed completely before batches 1 and 2 started concurrently
    assert.equal(callTrace[0], 'start:0');
    assert.equal(callTrace[1], 'end:0');
    assert.equal(maxConcurrentAfterWarm, 2);

    // System prompt is identical across calls and attributes are canonically sorted
    assert.equal(new Set(systemPromptsSeen).size, 1);
    assert.equal(systemPromptsSeen[0], AI_MATCH_SYSTEM_PROMPT);
    assert.deepEqual(attrsSeen[0], ['artist', 'releaseDate', 'title']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AI candidate-hash gating skips re-calling LLM after negative-cache expiry when candidates are unchanged, and re-runs when candidates change', async () => {
  const { tmpDir, ctx, authHeader, neteaseMock, spotifyMock, neAccountId, spAccountId } =
    await setupEnv();

  const originalFetch = globalThis.fetch;
  let aiCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://ai.example.test/')) {
      aiCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userPayload = JSON.parse(String(body.messages?.[1]?.content ?? '{}')) as {
        items?: Array<{ i: number; c: Array<{ c: number; t: string }> }>;
      };
      const results = (userPayload.items ?? []).map((item) => {
        const liveIdx = item.c.findIndex((x) => x.t === '晴天 (Live)');
        if (liveIdx >= 0) {
          return { i: item.i, decision: 'match', c: liveIdx, reason: 'Matched live candidate' };
        }
        return { i: item.i, decision: 'uncertain', c: item.c[0]?.c ?? null, reason: 'Duration mismatch' };
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ results }) } }],
          usage: { prompt_tokens: 1500, prompt_cache_hit_tokens: 1088, completion_tokens: 50 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      headers: authHeader,
      payload: {
        baseUrl: 'https://ai.example.test/v1',
        apiKey: 'sk-test-12345678',
        model: 'deepseek-chat',
      },
    });

    neteaseMock.playlists.set('liked', [
      {
        externalId: 'ne-hash-1',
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
        externalId: 'sp-uncertain-1',
        platform: 'spotify',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 285000, // >5s diff -> uncertain
      },
    ];

    const ruleRes = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/sync-rules',
        headers: authHeader,
        payload: {
          name: 'Hash Gate Rule',
          sourceAccountId: neAccountId,
          sourceTargetType: 'liked',
          sourceTargetId: 'liked',
          sourceTargetName: 'Liked Songs',
          destAccountId: spAccountId,
          destTargetType: 'liked',
          destTargetId: 'liked',
          destTargetName: 'Liked Songs',
          direction: 'one_way',
          aiMatchEnabled: true,
        },
      })
    ).json() as { rule: { id: string } };

    // Run 1: calls AI once and stores ai_candidates_hash
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(aiCalls, 1);

    // Expire negative mapping TTL and clear search cache, keeping catalog identical
    ctx.db.exec(`UPDATE track_mappings SET expires_at = '2020-01-01T00:00:00.000Z'; DELETE FROM track_search_cache;`);

    // Run 2: searches again, candidate hash matches -> must NOT call AI again
    await ctx.app.inject({
      method: 'POST',
      url: `/api/sync-rules/${ruleRes.rule.id}/run`,
      headers: authHeader,
      payload: { dryRun: false },
    });
    assert.equal(aiCalls, 1);

    // Now add a new candidate to Spotify catalog, expire negative cache & clear search cache
    spotifyMock.catalog.push({
      externalId: 'sp-live-new',
      platform: 'spotify',
      title: '晴天 (Live)',
      artists: ['周杰伦'],
      album: '演唱会',
      durationMs: 270000,
    });
    ctx.db.exec(`UPDATE track_mappings SET expires_at = '2020-01-01T00:00:00.000Z'; DELETE FROM track_search_cache;`);

    // Run 3: candidate hash changed -> AI re-evaluates and matches sp-live-new
    const run3 = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/sync-rules/${ruleRes.rule.id}/run`,
        headers: authHeader,
        payload: { dryRun: false },
      })
    ).json() as { run: { addedCount: number } };
    assert.equal(aiCalls, 2);
    assert.equal(run3.run.addedCount, 1);
    assert.ok(spotifyMock.playlists.get('liked')?.some((t) => t.externalId === 'sp-live-new'));
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
