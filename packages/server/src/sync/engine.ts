import crypto from 'node:crypto';
import {
  findRateLimitError,
  formatErrorDetails,
  type AiMatchSuggestion,
  type MatchAttribute,
  type MatchCandidate,
  type NotificationEventType,
  type PlatformId,
  type SongSyncStatus,
  type SyncDirection,
  type SyncScheduleMode,
  type SyncTargetType,
  type Track,
} from '@msync/shared';
import type { AccountStore } from '../accounts/store.js';
import { nowIso, type AppDatabase } from '../db/database.js';
import type { EventBus } from '../events/bus.js';
import type { AiConfigStore, AiMatchUsageStats } from '../matching/ai-matcher.js';
import { suggestMatchesWithAi } from '../matching/ai-matcher.js';
import {
  DEFAULT_MATCH_ATTRIBUTES,
  matchTrack,
  normalizeBaseText,
  parseTitleMetadata,
  scoreCandidate,
  type MatchOptions,
} from '../matching/matcher.js';
import type { NotificationManager } from '../notifications/registry.js';
import type { PluginManager } from '../plugins/manager.js';
import type { SnapshotManager } from '../snapshots/manager.js';

export interface SyncRuleRecord {
  id: string;
  name: string;
  enabled: boolean;
  sourceAccountId: string;
  sourceTargetType: SyncTargetType;
  sourceTargetId: string;
  sourceTargetName: string;
  destAccountId: string;
  destTargetType: SyncTargetType;
  destTargetId: string;
  destTargetName: string;
  direction: SyncDirection;
  scheduleMode: SyncScheduleMode;
  cronExpression: string | null;
  autoPollMinutes: number;
  allowDeletions: boolean;
  maxDeleteRatio: number;
  syncExisting: boolean;
  baselineTrackIds: { source?: string[]; dest?: string[] } | null;
  notifyEvents: NotificationEventType[];
  matchAttributes: MatchAttribute[];
  aiMatchEnabled: boolean;
  lastSourceFingerprint: string | null;
  lastDestFingerprint: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_RULE_NOTIFY_EVENTS: NotificationEventType[] = [
  'sync_completed',
  'uncertain_matches',
  'sync_failed',
];

export interface SyncRunRecord {
  id: string;
  ruleId: string;
  trigger: 'manual' | 'timer' | 'auto';
  dryRun: boolean;
  status: 'running' | 'completed' | 'partial' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  totalScanned: number;
  addedCount: number;
  removedCount: number;
  uncertainCount: number;
  unmatchedCount: number;
  failedCount: number;
  snapshotIds: string[];
  errorMessage: string | null;
  logs: string[];
}

interface LegEndpoint {
  legName: 'forward' | 'reverse';
  srcAccountId: string;
  srcTargetType: SyncTargetType;
  srcTargetId: string;
  srcTargetName: string;
  dstAccountId: string;
  dstTargetType: SyncTargetType;
  dstTargetId: string;
  dstTargetName: string;
}

const PLAYLIST_TRACKS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // shortcut: fingerprint-gated 24h cache assumes platform fingerprint changes on edits; shorten TTL if a platform has weak fingerprints
const MATCH_NEGATIVE_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ADD_FLUSH_BATCH_SIZE = 40;

function buildSearchQueries(track: Track): string[] {
  const parsed = parseTitleMetadata(track.title);
  const primaryArtist = track.artists[0] ?? '';
  const queries: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (q: string) => {
    const trimmed = q.trim();
    const norm = normalizeBaseText(trimmed);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      queries.push(trimmed);
    }
  };
  if (parsed.baseTitle && primaryArtist) {
    pushUnique(`${parsed.baseTitle} ${primaryArtist}`);
  }
  if (track.title && primaryArtist) {
    pushUnique(`${track.title} ${primaryArtist}`);
  }
  if (parsed.baseTitle) {
    pushUnique(parsed.baseTitle);
  }
  return queries;
}

function computeAiCandidatesHash(
  srcTrack: Track,
  candidates: MatchCandidate[],
  matchAttributes: MatchAttribute[]
): string {
  const payload = {
    attrs: [...matchAttributes].sort(),
    s: {
      t: srcTrack.title,
      a: srcTrack.artists,
      al: srcTrack.album,
      d: srcTrack.durationMs > 0 ? Math.round(srcTrack.durationMs / 1000) : 0,
      r: srcTrack.releaseDate ?? '',
      isrc: srcTrack.isrc ?? '',
    },
    c: candidates.slice(0, 5).map((cand) => ({
      id: cand.track.externalId,
      t: cand.track.title,
      a: cand.track.artists,
      al: cand.track.album,
      d: cand.track.durationMs > 0 ? Math.round(cand.track.durationMs / 1000) : 0,
      r: cand.track.releaseDate ?? '',
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

function findDirectMatchInList(
  source: Track,
  destTracks: Track[],
  opts?: MatchOptions
): Track | null {
  if (source.isrc) {
    const byIsrc = destTracks.find(
      (d) =>
        d.isrc &&
        d.isrc.toUpperCase() === source.isrc!.toUpperCase() &&
        Math.abs(d.durationMs - source.durationMs) <= 5000
    );
    if (byIsrc) return byIsrc;
  }

  const attrs = new Set<MatchAttribute>(
    opts?.attributes && opts.attributes.length > 0 ? opts.attributes : DEFAULT_MATCH_ATTRIBUTES
  );
  const srcParsed = parseTitleMetadata(source.title);
  for (const cand of destTracks) {
    const candParsed = parseTitleMetadata(cand.title);
    if (srcParsed.baseTitle && srcParsed.baseTitle === candParsed.baseTitle) {
      const score = scoreCandidate(source, cand, opts);
      if (
        score.composite >= 0.88 &&
        (!attrs.has('artist') || score.artistScore >= 0.75) &&
        !score.versionConflict &&
        (source.durationMs === 0 || cand.durationMs === 0 || score.durationDiffMs <= 5000)
      ) {
        return cand;
      }
    }
  }
  return null;
}

export class SyncEngine {
  private readonly activeRuleRuns = new Set<string>();

  constructor(
    private readonly db: AppDatabase,
    private readonly pluginManager: PluginManager,
    private readonly accountStore: AccountStore,
    private readonly snapshotManager: SnapshotManager,
    private readonly notifications: NotificationManager,
    private readonly eventBus: EventBus,
    private readonly aiConfigStore?: AiConfigStore
  ) {}

  isRuleRunning(ruleId: string): boolean {
    return this.activeRuleRuns.has(ruleId);
  }

  listRules(): SyncRuleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sync_rules ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRule(r));
  }

  getRule(id: string): SyncRuleRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sync_rules WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRule(row) : null;
  }

  createRule(input: {
    name: string;
    enabled?: boolean;
    sourceAccountId: string;
    sourceTargetType: SyncTargetType;
    sourceTargetId: string;
    sourceTargetName: string;
    destAccountId: string;
    destTargetType: SyncTargetType;
    destTargetId: string;
    destTargetName: string;
    direction?: SyncDirection;
    scheduleMode?: SyncScheduleMode;
    cronExpression?: string | null;
    autoPollMinutes?: number;
    allowDeletions?: boolean;
    maxDeleteRatio?: number;
    syncExisting?: boolean;
    notifyEvents?: NotificationEventType[];
    matchAttributes?: MatchAttribute[];
    aiMatchEnabled?: boolean;
  }): SyncRuleRecord {
    const id = crypto.randomUUID();
    const now = nowIso();
    const notifyEvents = input.notifyEvents ?? DEFAULT_RULE_NOTIFY_EVENTS;
    const matchAttributes =
      input.matchAttributes && input.matchAttributes.length > 0
        ? input.matchAttributes
        : DEFAULT_MATCH_ATTRIBUTES;

    this.db
      .prepare(
        `INSERT INTO sync_rules (
          id, name, enabled, source_account_id, source_target_type, source_target_id, source_target_name,
          dest_account_id, dest_target_type, dest_target_id, dest_target_name,
          direction, schedule_mode, cron_expression, auto_poll_minutes,
          allow_deletions, max_delete_ratio, sync_existing, notify_events_json,
          match_attributes_json, ai_match_enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.enabled === false ? 0 : 1,
        input.sourceAccountId,
        input.sourceTargetType,
        input.sourceTargetId,
        input.sourceTargetName,
        input.destAccountId,
        input.destTargetType,
        input.destTargetId,
        input.destTargetName,
        input.direction ?? 'one_way',
        input.scheduleMode ?? 'manual',
        input.cronExpression ?? null,
        Math.max(1, input.autoPollMinutes ?? 15),
        input.allowDeletions ? 1 : 0,
        Math.min(Math.max(input.maxDeleteRatio ?? 0.2, 0), 1),
        input.syncExisting === false ? 0 : 1,
        JSON.stringify(notifyEvents),
        JSON.stringify(matchAttributes),
        input.aiMatchEnabled ? 1 : 0,
        now,
        now
      );
    return this.getRule(id)!;
  }

  updateRule(
    id: string,
    input: Partial<{
      name: string;
      enabled: boolean;
      sourceAccountId: string;
      sourceTargetType: SyncTargetType;
      sourceTargetId: string;
      sourceTargetName: string;
      destAccountId: string;
      destTargetType: SyncTargetType;
      destTargetId: string;
      destTargetName: string;
      direction: SyncDirection;
      scheduleMode: SyncScheduleMode;
      cronExpression: string | null;
      autoPollMinutes: number;
      allowDeletions: boolean;
      maxDeleteRatio: number;
      syncExisting: boolean;
      notifyEvents: NotificationEventType[];
      matchAttributes: MatchAttribute[];
      aiMatchEnabled: boolean;
    }>
  ): SyncRuleRecord {
    const existing = this.getRule(id);
    if (!existing) throw new Error(`Sync rule not found: ${id}`);

    const now = nowIso();
    const matchAttributes =
      input.matchAttributes && input.matchAttributes.length > 0
        ? input.matchAttributes
        : existing.matchAttributes;
    const nextSrcAcct = input.sourceAccountId ?? existing.sourceAccountId;
    const nextSrcType = input.sourceTargetType ?? existing.sourceTargetType;
    const nextSrcId = input.sourceTargetId ?? existing.sourceTargetId;
    const nextDstAcct = input.destAccountId ?? existing.destAccountId;
    const nextDstType = input.destTargetType ?? existing.destTargetType;
    const nextDstId = input.destTargetId ?? existing.destTargetId;
    const nextSyncExisting = input.syncExisting ?? existing.syncExisting;
    const resetBaseline =
      nextSrcAcct !== existing.sourceAccountId ||
      nextSrcType !== existing.sourceTargetType ||
      nextSrcId !== existing.sourceTargetId ||
      nextDstAcct !== existing.destAccountId ||
      nextDstType !== existing.destTargetType ||
      nextDstId !== existing.destTargetId ||
      (!nextSyncExisting && existing.syncExisting);

    this.db
      .prepare(
        `UPDATE sync_rules SET
          name = ?, enabled = ?,
          source_account_id = ?, source_target_type = ?, source_target_id = ?, source_target_name = ?,
          dest_account_id = ?, dest_target_type = ?, dest_target_id = ?, dest_target_name = ?,
          direction = ?, schedule_mode = ?, cron_expression = ?, auto_poll_minutes = ?,
          allow_deletions = ?, max_delete_ratio = ?, sync_existing = ?,
          baseline_track_ids_json = CASE WHEN ? = 1 THEN NULL ELSE baseline_track_ids_json END,
          notify_events_json = ?, match_attributes_json = ?, ai_match_enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name ?? existing.name,
        (input.enabled ?? existing.enabled) ? 1 : 0,
        nextSrcAcct,
        nextSrcType,
        nextSrcId,
        input.sourceTargetName ?? existing.sourceTargetName,
        nextDstAcct,
        nextDstType,
        nextDstId,
        input.destTargetName ?? existing.destTargetName,
        input.direction ?? existing.direction,
        input.scheduleMode ?? existing.scheduleMode,
        input.cronExpression !== undefined ? input.cronExpression : existing.cronExpression,
        Math.max(1, input.autoPollMinutes ?? existing.autoPollMinutes),
        (input.allowDeletions ?? existing.allowDeletions) ? 1 : 0,
        Math.min(Math.max(input.maxDeleteRatio ?? existing.maxDeleteRatio, 0), 1),
        nextSyncExisting ? 1 : 0,
        resetBaseline ? 1 : 0,
        JSON.stringify(input.notifyEvents ?? existing.notifyEvents),
        JSON.stringify(matchAttributes),
        (input.aiMatchEnabled ?? existing.aiMatchEnabled) ? 1 : 0,
        now,
        id
      );
    return this.getRule(id)!;
  }

  deleteRule(id: string): boolean {
    this.db.prepare('DELETE FROM song_sync_items WHERE rule_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM sync_rules WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listRuns(ruleId?: string, limit = 50): SyncRunRecord[] {
    const rows = (
      ruleId
        ? this.db
            .prepare('SELECT * FROM sync_runs WHERE rule_id = ? ORDER BY started_at DESC LIMIT ?')
            .all(ruleId, limit)
        : this.db
            .prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT ?')
            .all(limit)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  getRun(id: string): SyncRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sync_runs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  recoverStaleRuns(): number {
    const res = this.db
      .prepare(
        `UPDATE sync_runs
         SET status = 'failed',
             finished_at = ?,
             error_message = COALESCE(error_message, 'Interrupted by server restart')
         WHERE status = 'running'`
      )
      .run(nowIso());
    return Number(res.changes);
  }

  async runSyncRule(
    ruleId: string,
    opts: {
      trigger?: 'manual' | 'timer' | 'auto';
      dryRun?: boolean;
      knownFingerprints?: { source?: string; dest?: string };
    } = {}
  ): Promise<SyncRunRecord> {
    if (this.activeRuleRuns.has(ruleId)) {
      throw new Error('A sync run is already in progress for this rule');
    }

    const rule = this.getRule(ruleId);
    if (!rule) throw new Error(`Sync rule not found: ${ruleId}`);

    const trigger = opts.trigger ?? 'manual';
    const dryRun = Boolean(opts.dryRun);
    const runId = crypto.randomUUID();
    const startedAt = nowIso();
    const logs: string[] = [];
    const snapshotIds: string[] = [];

    const log = (msg: string) => {
      const entry = `[${new Date().toISOString()}] ${msg}`;
      logs.push(entry);
    };

    this.activeRuleRuns.add(ruleId);
    this.db
      .prepare(
        `INSERT INTO sync_runs (id, rule_id, trigger, dry_run, status, started_at)
         VALUES (?, ?, ?, ?, 'running', ?)`
      )
      .run(runId, ruleId, trigger, dryRun ? 1 : 0, startedAt);

    this.eventBus.emit('sync_started', { runId, ruleId, ruleName: rule.name, trigger, dryRun });

    let totalScanned = 0;
    let addedCount = 0;
    let removedCount = 0;
    let uncertainCount = 0;
    let unmatchedCount = 0;
    let failedCount = 0;
    const prevUnresolved = new Set(
      (
        this.db
          .prepare(
            `SELECT direction_leg || ':' || source_track_id AS k FROM song_sync_items
             WHERE rule_id = ? AND status IN ('uncertain', 'unmatched')`
          )
          .all(ruleId) as Array<{ k: string }>
      ).map((r) => r.k)
    );
    const reviewSummaryItems: Array<{
      key: string;
      title: string;
      artists: string;
      status: 'uncertain' | 'unmatched';
      ai: AiMatchSuggestion | null;
    }> = [];
    const matchOpts: MatchOptions = { attributes: rule.matchAttributes };
    let ruleBaseline = rule.baselineTrackIds;
    const liveSearchesByPlatform = new Map<PlatformId, { used: number; limit: number }>();
    const getPlatformBudget = (platform: PlatformId) => {
      let budget = liveSearchesByPlatform.get(platform);
      if (!budget) {
        const limit = this.pluginManager.getRateLimitConfig(platform)?.maxSearchesPerRun ?? 0;
        budget = { used: 0, limit };
        liveSearchesByPlatform.set(platform, budget);
      }
      return budget;
    };
    let runStoppedByRateLimit = false;
    let rateLimitNote: string | null = null;
    let totalDeferredByBudget = 0;

    try {
      const legs: LegEndpoint[] = [
        {
          legName: 'forward',
          srcAccountId: rule.sourceAccountId,
          srcTargetType: rule.sourceTargetType,
          srcTargetId: rule.sourceTargetId,
          srcTargetName: rule.sourceTargetName,
          dstAccountId: rule.destAccountId,
          dstTargetType: rule.destTargetType,
          dstTargetId: rule.destTargetId,
          dstTargetName: rule.destTargetName,
        },
      ];

      if (rule.direction === 'two_way') {
        legs.push({
          legName: 'reverse',
          srcAccountId: rule.destAccountId,
          srcTargetType: rule.destTargetType,
          srcTargetId: rule.destTargetId,
          srcTargetName: rule.destTargetName,
          dstAccountId: rule.sourceAccountId,
          dstTargetType: rule.sourceTargetType,
          dstTargetId: rule.sourceTargetId,
          dstTargetName: rule.sourceTargetName,
        });
      }

      const runPlaylistCache = new Map<
        string,
        { tracks: Track[]; fingerprint: string | null; fromCache: boolean }
      >();
      const loadTracks = async (
        accountId: string,
        plugin: ReturnType<PluginManager['getEnabledPlugin']>,
        ctx: ReturnType<AccountStore['getPluginAccountContext']>['ctx'],
        targetType: SyncTargetType,
        targetId: string,
        knownFp?: string | null
      ) => {
        const key = `${accountId}:${targetType}:${targetId}`;
        const existing = runPlaylistCache.get(key);
        if (existing) return existing;
        const loaded = await this.getPlaylistTracksCached(
          accountId,
          plugin,
          ctx,
          targetType,
          targetId,
          knownFp
        );
        runPlaylistCache.set(key, loaded);
        return loaded;
      };

      for (const leg of legs) {
        log(`Starting leg "${leg.legName}": ${leg.srcTargetName} -> ${leg.dstTargetName}`);
        const { account: srcAcct, ctx: srcCtx } = this.accountStore.getPluginAccountContext(
          leg.srcAccountId
        );
        const { account: dstAcct, ctx: dstCtx } = this.accountStore.getPluginAccountContext(
          leg.dstAccountId
        );

        const srcPlugin = this.pluginManager.getEnabledPlugin(srcAcct.pluginId);
        const dstPlugin = this.pluginManager.getEnabledPlugin(dstAcct.pluginId);

        const srcLoaded = await loadTracks(
          srcAcct.id,
          srcPlugin,
          srcCtx,
          leg.srcTargetType,
          leg.srcTargetId,
          leg.legName === 'forward' ? opts.knownFingerprints?.source : undefined
        );
        const dstLoaded = await loadTracks(
          dstAcct.id,
          dstPlugin,
          dstCtx,
          leg.dstTargetType,
          leg.dstTargetId,
          leg.legName === 'forward' ? opts.knownFingerprints?.dest : undefined
        );
        const srcTracks = srcLoaded.tracks;
        const dstTracks = dstLoaded.tracks;

        log(
          `Loaded ${srcTracks.length} source tracks (${srcAcct.pluginId}${srcLoaded.fromCache ? ', cached' : ''}) and ${dstTracks.length} destination tracks (${dstAcct.pluginId}${dstLoaded.fromCache ? ', cached' : ''})`
        );
        totalScanned += srcTracks.length;

        const dstById = new Map(dstTracks.map((t) => [t.externalId, t]));
        const initialDstIds = new Set(dstTracks.map((t) => t.externalId));
        const trackIdsToAdd: string[] = [];
        const tracksToAddById = new Map<string, Track>();
        const flushedAddedIds: string[] = [];
        const matchedSourceTrackIds = new Set<string>();
        const expectedDstIds = new Set<string>();
        let preSyncSnapshotCreated = false;
        let deferredByBudget = 0;
        let budgetNoticeLogged = false;
        let legStoppedByRateLimit = false;

        const ensurePreSyncSnapshot = () => {
          if (preSyncSnapshotCreated || dryRun) return;
          const snapshot = this.snapshotManager.createSnapshot({
            accountId: dstAcct.id,
            platform: dstAcct.pluginId,
            targetType: leg.dstTargetType,
            targetId: leg.dstTargetId,
            targetName: leg.dstTargetName,
            tracks: dstTracks,
            syncRunId: runId,
            reason: 'pre_sync',
          });
          snapshotIds.push(snapshot.id);
          preSyncSnapshotCreated = true;
          log(
            `Created mandatory pre-sync snapshot ${snapshot.id} (${snapshot.trackCount} tracks, sha256=${snapshot.checksum.slice(0, 12)})`
          );
        };

        const flushPendingAdds = async (label: string) => {
          if (dryRun || trackIdsToAdd.length === 0) return;
          ensurePreSyncSnapshot();
          const batch = trackIdsToAdd.splice(0, trackIdsToAdd.length);
          try {
            await dstPlugin.addTracks(
              dstCtx,
              leg.dstTargetId,
              leg.dstTargetType === 'liked',
              batch
            );
          } catch (err) {
            if (findRateLimitError(err)) {
              legStoppedByRateLimit = true;
              runStoppedByRateLimit = true;
              rateLimitNote = formatErrorDetails(err);
              log(
                `Rate limited while adding ${batch.length} track(s) to ${leg.dstTargetName}: ${rateLimitNote}. Matched tracks stay queued as pending until cooldown lifts.`
              );
              return;
            }
            throw err;
          }

          addedCount += batch.length;
          const syncedAt = nowIso();
          const syncStmt = this.db.prepare(
            `UPDATE song_sync_items SET status = 'synced', updated_at = ?
             WHERE rule_id = ? AND direction_leg = ? AND status = 'pending' AND dest_track_id = ?`
          );
          for (const id of batch) {
            flushedAddedIds.push(id);
            const t = tracksToAddById.get(id);
            if (t) dstById.set(id, t);
            syncStmt.run(syncedAt, ruleId, leg.legName, id);
          }
          log(`Added ${batch.length} track(s) to ${leg.dstTargetName} (${label})`);
        };

        let baselineSet: Set<string> | null = null;
        if (!rule.syncExisting) {
          if (!ruleBaseline && leg.legName === 'forward') {
            ruleBaseline = {
              source: srcTracks.map((t) => t.externalId),
              dest: dstTracks.map((t) => t.externalId),
            };
            if (!dryRun) {
              this.db
                .prepare('UPDATE sync_rules SET baseline_track_ids_json = ? WHERE id = ?')
                .run(JSON.stringify(ruleBaseline), ruleId);
            }
            log(
              `Captured baseline (${ruleBaseline.source?.length ?? 0} source, ${ruleBaseline.dest?.length ?? 0} dest tracks) because "sync existing" is disabled.`
            );
          }
          const ids =
            leg.legName === 'forward'
              ? (ruleBaseline?.source ?? [])
              : (ruleBaseline?.dest ?? []);
          baselineSet = new Set(ids);
          for (const id of ruleBaseline?.dest ?? []) {
            expectedDstIds.add(id);
          }
        }

        const pendingAiItems: Array<{
          srcTrack: Track;
          candidates: MatchCandidate[];
          candHash: string;
          detBestTrack: Track | null;
          detBestScore: number | null;
          detStatus: 'uncertain' | 'unmatched';
          detReason: string;
        }> = [];

        for (const srcTrack of srcTracks) {
          if (baselineSet?.has(srcTrack.externalId)) {
            continue;
          }

          // 1. Check existing user/cached mapping
          const mapping = this.db
            .prepare(
              `SELECT * FROM track_mappings
               WHERE source_platform = ? AND source_track_id = ? AND dest_platform = ?`
            )
            .get(srcAcct.pluginId, srcTrack.externalId, dstAcct.pluginId) as
            | Record<string, unknown>
            | undefined;

          if (mapping && mapping.status === 'skipped') {
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: null,
              status: 'skipped',
              confidenceScore: null,
              matchReason: 'Skipped by admin',
              candidates: [],
              runId,
            });
            continue;
          }

          if (mapping && mapping.dest_track_id && dstById.has(String(mapping.dest_track_id))) {
            const existingDst = dstById.get(String(mapping.dest_track_id))!;
            expectedDstIds.add(existingDst.externalId);
            matchedSourceTrackIds.add(srcTrack.externalId);
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: existingDst,
              status: 'synced',
              confidenceScore: mapping.confidence_score !== null ? Number(mapping.confidence_score) : 1,
              matchReason: `Already present via ${String(mapping.verified_by)} mapping`,
              candidates: [],
              runId,
            });
            continue;
          }

          // 2. Check if already in destination playlist directly
          const direct = findDirectMatchInList(srcTrack, dstTracks, matchOpts);
          if (direct) {
            expectedDstIds.add(direct.externalId);
            matchedSourceTrackIds.add(srcTrack.externalId);
            this.saveMapping(srcAcct.pluginId, srcTrack.externalId, dstAcct.pluginId, direct, 'confident', 1, 'direct_match');
            this.saveReverseMapping(dstAcct.pluginId, direct.externalId, srcAcct.pluginId, srcTrack, 1, 'direct_match');
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: direct,
              status: 'synced',
              confidenceScore: 1,
              matchReason: 'Already present in destination library',
              candidates: [],
              runId,
            });
            continue;
          }

          // 3. If user already approved a destination track (or cached confident mapping exists), use it
          if (mapping && mapping.status === 'confident' && mapping.dest_track_json) {
            const cachedDst = JSON.parse(String(mapping.dest_track_json)) as Track;
            expectedDstIds.add(cachedDst.externalId);
            tracksToAddById.set(cachedDst.externalId, cachedDst);
            if (!trackIdsToAdd.includes(cachedDst.externalId)) {
              trackIdsToAdd.push(cachedDst.externalId);
            }
            matchedSourceTrackIds.add(srcTrack.externalId);
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: cachedDst,
              status: 'pending',
              confidenceScore: mapping.confidence_score !== null ? Number(mapping.confidence_score) : 1,
              matchReason: `Matched via ${String(mapping.verified_by)} mapping`,
              candidates: [{ track: cachedDst, score: scoreCandidate(srcTrack, cachedDst, matchOpts) }],
              runId,
            });
            if (!dryRun && trackIdsToAdd.length >= ADD_FLUSH_BATCH_SIZE) {
              await flushPendingAdds('batch');
              if (legStoppedByRateLimit) break;
            }
            continue;
          }

          // 3b. Reuse cached negative match result (uncertain / unmatched) within TTL
          if (
            mapping &&
            (mapping.status === 'uncertain' || mapping.status === 'unmatched') &&
            (!mapping.expires_at || String(mapping.expires_at) > nowIso())
          ) {
            const cachedDst = mapping.dest_track_json
              ? (JSON.parse(String(mapping.dest_track_json)) as Track)
              : null;
            const cachedCandidates = mapping.candidates_json
              ? (JSON.parse(String(mapping.candidates_json)) as MatchCandidate[])
              : [];
            const cachedAi = mapping.ai_suggestion_json
              ? (JSON.parse(String(mapping.ai_suggestion_json)) as AiMatchSuggestion)
              : null;
            const cachedStatus = mapping.status === 'uncertain' ? 'uncertain' : 'unmatched';
            const cachedScore =
              mapping.confidence_score !== null ? Number(mapping.confidence_score) : null;
            const cachedReason = mapping.match_reason
              ? String(mapping.match_reason)
              : `Cached ${cachedStatus} result`;

            if (rule.aiMatchEnabled && !cachedAi) {
              pendingAiItems.push({
                srcTrack,
                candidates: cachedCandidates,
                candHash: computeAiCandidatesHash(srcTrack, cachedCandidates, rule.matchAttributes),
                detBestTrack: cachedDst,
                detBestScore: cachedScore,
                detStatus: cachedStatus,
                detReason: cachedReason,
              });
              continue;
            }

            if (cachedStatus === 'uncertain') uncertainCount += 1;
            else unmatchedCount += 1;
            reviewSummaryItems.push({
              key: `${leg.legName}:${srcTrack.externalId}`,
              title: srcTrack.title,
              artists: srcTrack.artists.join(', '),
              status: cachedStatus,
              ai: cachedAi,
            });
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: cachedDst,
              status: cachedStatus,
              confidenceScore: cachedScore,
              matchReason: cachedReason,
              candidates: cachedCandidates,
              aiSuggestion: cachedAi,
              runId,
            });
            continue;
          }

          if (legStoppedByRateLimit) {
            break;
          }

          // 4. Search destination platform (with 14-day search cache + per-run search budget)
          const budget = getPlatformBudget(dstAcct.pluginId);
          let searchRes: { tracks: Track[]; fromCache: boolean; budgetExhausted?: boolean };
          try {
            searchRes = await this.searchWithCache(
              dstAcct.pluginId,
              dstCtx,
              dstPlugin,
              srcTrack,
              false,
              matchOpts,
              budget
            );
          } catch (err) {
            if (findRateLimitError(err)) {
              legStoppedByRateLimit = true;
              runStoppedByRateLimit = true;
              rateLimitNote = formatErrorDetails(err);
              log(`Rate limited on ${dstAcct.pluginId}: ${rateLimitNote}. Stopping searches for this run.`);
              break;
            }
            throw err;
          }

          if (searchRes.budgetExhausted) {
            deferredByBudget += 1;
            if (!budgetNoticeLogged) {
              budgetNoticeLogged = true;
              log(
                `Reached per-run search budget (${budget.limit}) for ${dstAcct.pluginId}; deferring remaining uncached tracks while finishing cached matches.`
              );
            }
            continue;
          }

          const candidates = searchRes.tracks;
          const result = matchTrack(srcTrack, candidates, matchOpts);

          if (result.status === 'confident' && result.bestMatch) {
            const best = result.bestMatch;
            expectedDstIds.add(best.track.externalId);
            if (!dstById.has(best.track.externalId) && !trackIdsToAdd.includes(best.track.externalId)) {
              trackIdsToAdd.push(best.track.externalId);
              tracksToAddById.set(best.track.externalId, best.track);
            }
            matchedSourceTrackIds.add(srcTrack.externalId);
            this.saveMapping(
              srcAcct.pluginId,
              srcTrack.externalId,
              dstAcct.pluginId,
              best.track,
              'confident',
              best.score.composite,
              'auto',
              { matchReason: result.reason, expiresAt: null }
            );
            this.saveReverseMapping(
              dstAcct.pluginId,
              best.track.externalId,
              srcAcct.pluginId,
              srcTrack,
              best.score.composite,
              'auto'
            );
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: best.track,
              status: dstById.has(best.track.externalId) ? 'synced' : 'pending',
              confidenceScore: best.score.composite,
              matchReason: result.reason,
              candidates: result.candidates,
              runId,
            });
            if (!dryRun && trackIdsToAdd.length >= ADD_FLUSH_BATCH_SIZE) {
              await flushPendingAdds('batch');
              if (legStoppedByRateLimit) break;
            }
          } else if (rule.aiMatchEnabled) {
            const candHash = computeAiCandidatesHash(
              srcTrack,
              result.candidates,
              rule.matchAttributes
            );
            if (
              mapping &&
              (mapping.status === 'uncertain' || mapping.status === 'unmatched') &&
              Boolean(mapping.ai_suggestion_json) &&
              mapping.ai_candidates_hash === candHash
            ) {
              const cachedAi = JSON.parse(String(mapping.ai_suggestion_json)) as AiMatchSuggestion;
              const reviewStatus: 'uncertain' | 'unmatched' =
                result.status === 'uncertain' || cachedAi.decision === 'uncertain'
                  ? 'uncertain'
                  : 'unmatched';
              if (reviewStatus === 'uncertain') uncertainCount += 1;
              else unmatchedCount += 1;

              const displayTrack = cachedAi.suggestedTrack ?? result.bestMatch?.track ?? null;
              const detScore =
                result.status === 'uncertain'
                  ? (result.bestMatch?.score.composite ?? null)
                  : (result.candidates[0]?.score.composite ?? 0);
              const reasonText = `AI (${cachedAi.decision}): ${cachedAi.reason}`;
              reviewSummaryItems.push({
                key: `${leg.legName}:${srcTrack.externalId}`,
                title: srcTrack.title,
                artists: srcTrack.artists.join(', '),
                status: reviewStatus,
                ai: cachedAi,
              });
              const negExpires = new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString();
              this.saveMapping(
                srcAcct.pluginId,
                srcTrack.externalId,
                dstAcct.pluginId,
                displayTrack,
                reviewStatus,
                detScore,
                'auto',
                {
                  matchReason: reasonText,
                  candidates: result.candidates,
                  aiSuggestion: cachedAi,
                  aiCandidatesHash: candHash,
                  expiresAt: negExpires,
                }
              );
              this.upsertSongSyncItem({
                ruleId,
                legName: leg.legName,
                srcAccountId: srcAcct.id,
                srcPlatform: srcAcct.pluginId,
                srcTrack,
                dstAccountId: dstAcct.id,
                dstPlatform: dstAcct.pluginId,
                dstTrack: displayTrack,
                status: reviewStatus,
                confidenceScore: detScore,
                matchReason: reasonText,
                candidates: result.candidates,
                aiSuggestion: cachedAi,
                runId,
              });
              continue;
            }

            pendingAiItems.push({
              srcTrack,
              candidates: result.candidates,
              candHash,
              detBestTrack: result.bestMatch?.track ?? null,
              detBestScore:
                result.status === 'uncertain'
                  ? (result.bestMatch?.score.composite ?? null)
                  : (result.candidates[0]?.score.composite ?? 0),
              detStatus: result.status === 'uncertain' ? 'uncertain' : 'unmatched',
              detReason: result.reason,
            });
          } else if (result.status === 'uncertain') {
            uncertainCount += 1;
            reviewSummaryItems.push({
              key: `${leg.legName}:${srcTrack.externalId}`,
              title: srcTrack.title,
              artists: srcTrack.artists.join(', '),
              status: 'uncertain',
              ai: null,
            });
            const negExpires = new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString();
            this.saveMapping(
              srcAcct.pluginId,
              srcTrack.externalId,
              dstAcct.pluginId,
              result.bestMatch?.track ?? null,
              'uncertain',
              result.bestMatch?.score.composite ?? null,
              'auto',
              { matchReason: result.reason, candidates: result.candidates, expiresAt: negExpires }
            );
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: result.bestMatch?.track ?? null,
              status: 'uncertain',
              confidenceScore: result.bestMatch?.score.composite ?? null,
              matchReason: result.reason,
              candidates: result.candidates,
              runId,
            });
          } else {
            unmatchedCount += 1;
            reviewSummaryItems.push({
              key: `${leg.legName}:${srcTrack.externalId}`,
              title: srcTrack.title,
              artists: srcTrack.artists.join(', '),
              status: 'unmatched',
              ai: null,
            });
            const negExpires = new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString();
            this.saveMapping(
              srcAcct.pluginId,
              srcTrack.externalId,
              dstAcct.pluginId,
              null,
              'unmatched',
              result.candidates[0]?.score.composite ?? 0,
              'auto',
              { matchReason: result.reason, candidates: result.candidates, expiresAt: negExpires }
            );
            this.upsertSongSyncItem({
              ruleId,
              legName: leg.legName,
              srcAccountId: srcAcct.id,
              srcPlatform: srcAcct.pluginId,
              srcTrack,
              dstAccountId: dstAcct.id,
              dstPlatform: dstAcct.pluginId,
              dstTrack: null,
              status: 'unmatched',
              confidenceScore: result.candidates[0]?.score.composite ?? 0,
              matchReason: result.reason,
              candidates: result.candidates,
              runId,
            });
          }
        }

        // Batch Cloud AI matching for unresolved tracks when enabled on this rule
        if (pendingAiItems.length > 0) {
          let aiResults = new Map<string, AiMatchSuggestion>();
          const aiCfg = this.aiConfigStore?.getRawConfig();
          let aiStats: AiMatchUsageStats | undefined;
          if (aiCfg?.baseUrl && aiCfg?.apiKey && aiCfg?.model) {
            try {
              aiResults = await suggestMatchesWithAi(
                aiCfg,
                pendingAiItems.map((p) => ({
                  key: p.srcTrack.externalId,
                  sourceTrack: p.srcTrack,
                  candidates: p.candidates,
                })),
                rule.matchAttributes,
                {
                  onStats: (s) => {
                    aiStats = s;
                  },
                }
              );
              const usageDetails: string[] = [];
              if (aiStats) {
                if (aiStats.batches > 0) usageDetails.push(`${aiStats.batches} batch(es)`);
                if (aiStats.skippedEmptyItems > 0) {
                  usageDetails.push(`${aiStats.skippedEmptyItems} empty-candidate local skip(s)`);
                }
                if (aiStats.promptTokens > 0) {
                  const hitPct = Math.round(
                    (aiStats.cachedPromptTokens / aiStats.promptTokens) * 100
                  );
                  usageDetails.push(
                    `tokens: ${aiStats.cachedPromptTokens}/${aiStats.promptTokens} cached input (${hitPct}%), ${aiStats.completionTokens} output`
                  );
                }
              }
              log(
                `AI matcher evaluated ${pendingAiItems.length} track(s) (${aiResults.size} results${
                  usageDetails.length > 0 ? `; ${usageDetails.join(', ')}` : ''
                })`
              );
            } catch (aiErr) {
              log(
                `AI matcher warning: ${aiErr instanceof Error ? aiErr.message : String(aiErr)}. Holding tracks for manual review.`
              );
            }
          } else {
            log(
              `AI match enabled on rule "${rule.name}", but Cloud AI is not configured. Holding ${pendingAiItems.length} track(s) for manual review.`
            );
          }

          const negExpires = new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString();
          for (const p of pendingAiItems) {
            const ai = aiResults.get(p.srcTrack.externalId) ?? null;
            if (ai?.decision === 'match' && ai.suggestedTrack) {
              const chosen = ai.suggestedTrack;
              expectedDstIds.add(chosen.externalId);
              if (!dstById.has(chosen.externalId) && !trackIdsToAdd.includes(chosen.externalId)) {
                trackIdsToAdd.push(chosen.externalId);
                tracksToAddById.set(chosen.externalId, chosen);
              }
              matchedSourceTrackIds.add(p.srcTrack.externalId);
              const reason = `AI match: ${ai.reason}`;
              this.saveMapping(
                srcAcct.pluginId,
                p.srcTrack.externalId,
                dstAcct.pluginId,
                chosen,
                'confident',
                0.9,
                'ai',
                {
                  matchReason: reason,
                  aiSuggestion: ai,
                  aiCandidatesHash: p.candHash,
                  expiresAt: null,
                }
              );
              this.saveReverseMapping(
                dstAcct.pluginId,
                chosen.externalId,
                srcAcct.pluginId,
                p.srcTrack,
                0.9,
                'ai'
              );
              this.upsertSongSyncItem({
                ruleId,
                legName: leg.legName,
                srcAccountId: srcAcct.id,
                srcPlatform: srcAcct.pluginId,
                srcTrack: p.srcTrack,
                dstAccountId: dstAcct.id,
                dstPlatform: dstAcct.pluginId,
                dstTrack: chosen,
                status: dstById.has(chosen.externalId) ? 'synced' : 'pending',
                confidenceScore: 0.9,
                matchReason: reason,
                candidates: p.candidates,
                aiSuggestion: ai,
                runId,
              });
            } else {
              const reviewStatus: 'uncertain' | 'unmatched' =
                p.detStatus === 'uncertain' || ai?.decision === 'uncertain'
                  ? 'uncertain'
                  : 'unmatched';
              if (reviewStatus === 'uncertain') uncertainCount += 1;
              else unmatchedCount += 1;

              const displayTrack = ai?.suggestedTrack ?? p.detBestTrack;
              const reasonText = ai ? `AI (${ai.decision}): ${ai.reason}` : p.detReason;
              reviewSummaryItems.push({
                key: `${leg.legName}:${p.srcTrack.externalId}`,
                title: p.srcTrack.title,
                artists: p.srcTrack.artists.join(', '),
                status: reviewStatus,
                ai,
              });
              this.saveMapping(
                srcAcct.pluginId,
                p.srcTrack.externalId,
                dstAcct.pluginId,
                displayTrack,
                reviewStatus,
                p.detBestScore,
                'auto',
                {
                  matchReason: reasonText,
                  candidates: p.candidates,
                  aiSuggestion: ai,
                  aiCandidatesHash: p.candHash,
                  expiresAt: negExpires,
                }
              );
              this.upsertSongSyncItem({
                ruleId,
                legName: leg.legName,
                srcAccountId: srcAcct.id,
                srcPlatform: srcAcct.pluginId,
                srcTrack: p.srcTrack,
                dstAccountId: dstAcct.id,
                dstPlatform: dstAcct.pluginId,
                dstTrack: displayTrack,
                status: reviewStatus,
                confidenceScore: p.detBestScore,
                matchReason: reasonText,
                candidates: p.candidates,
                aiSuggestion: ai,
                runId,
              });
            }
          }
        }

        // Flush remaining pending additions matched in this leg (even if earlier searches hit cap/429)
        if (!dryRun && !legStoppedByRateLimit) {
          await flushPendingAdds('final');
        }

        const legIncomplete = deferredByBudget > 0 || legStoppedByRateLimit;
        totalDeferredByBudget += deferredByBudget;
        if (deferredByBudget > 0) {
          log(
            `Deferred ${deferredByBudget} uncached track(s) on leg "${leg.legName}" due to per-run search budget; next run will resume from cache.`
          );
        }

        // Compute optional deletions only when allowDeletions is enabled, rule is one_way, and the full source scan completed
        let trackIdsToRemove: string[] = [];
        if (rule.allowDeletions && rule.direction === 'one_way' && dstTracks.length > 0) {
          if (legIncomplete) {
            log(
              `Skipping deletions on leg "${leg.legName}" because not all source tracks were scanned cleanly.`
            );
          } else {
            for (const dstTrack of dstTracks) {
              if (!expectedDstIds.has(dstTrack.externalId)) {
                trackIdsToRemove.push(dstTrack.externalId);
              }
            }
            const deleteRatio = trackIdsToRemove.length / dstTracks.length;
            if (deleteRatio > rule.maxDeleteRatio) {
              log(
                `SAFETY ABORT on deletions: ${trackIdsToRemove.length}/${dstTracks.length} (${(
                  deleteRatio * 100
                ).toFixed(1)}%) exceeds maxDeleteRatio ${(rule.maxDeleteRatio * 100).toFixed(1)}%. Skipping deletions.`
              );
              trackIdsToRemove = [];
            }
          }
        }

        if (dryRun) {
          log(
            `Dry run summary for leg "${leg.legName}": would add ${trackIdsToAdd.length}, remove ${trackIdsToRemove.length}${
              deferredByBudget > 0 ? `, deferred ${deferredByBudget} by search budget` : ''
            }`
          );
          continue;
        }

        if (trackIdsToRemove.length > 0 && !legStoppedByRateLimit) {
          ensurePreSyncSnapshot();
          try {
            await dstPlugin.removeTracks(
              dstCtx,
              leg.dstTargetId,
              leg.dstTargetType === 'liked',
              trackIdsToRemove
            );
            removedCount += trackIdsToRemove.length;
            log(`Removed ${trackIdsToRemove.length} track(s) from ${leg.dstTargetName}`);
          } catch (err) {
            if (findRateLimitError(err)) {
              legStoppedByRateLimit = true;
              runStoppedByRateLimit = true;
              rateLimitNote = formatErrorDetails(err);
              log(`Rate limited while removing tracks from ${leg.dstTargetName}: ${rateLimitNote}`);
            } else {
              throw err;
            }
          }
        }

        const didMutate = flushedAddedIds.length > 0 || (removedCount > 0 && trackIdsToRemove.length > 0);
        if (didMutate) {
          const removeSet = new Set(removedCount > 0 ? trackIdsToRemove : []);
          const nextDstTracks = dstTracks.filter((t) => !removeSet.has(t.externalId));
          const addedInDst = new Set(initialDstIds);
          for (const addId of flushedAddedIds) {
            if (!addedInDst.has(addId)) {
              addedInDst.add(addId);
              const addedTrack = tracksToAddById.get(addId);
              if (addedTrack) nextDstTracks.push(addedTrack);
            }
          }

          let newDstFp: string | null = null;
          if (!legStoppedByRateLimit) {
            try {
              newDstFp = await dstPlugin.getPlaylistFingerprint(
                dstCtx,
                leg.dstTargetId,
                leg.dstTargetType === 'liked'
              );
            } catch {
              newDstFp = null;
            }
          }

          const dstCacheKey = `${dstAcct.id}:${leg.dstTargetType}:${leg.dstTargetId}`;
          if (newDstFp) {
            this.savePlaylistTracksCache(
              dstAcct.id,
              leg.dstTargetType,
              leg.dstTargetId,
              newDstFp,
              nextDstTracks
            );
            runPlaylistCache.set(dstCacheKey, {
              tracks: nextDstTracks,
              fingerprint: newDstFp,
              fromCache: false,
            });
          } else {
            this.invalidatePlaylistTracksCache(dstAcct.id, leg.dstTargetType, leg.dstTargetId);
            runPlaylistCache.delete(dstCacheKey);
          }

          if (!legIncomplete) {
            if (leg.legName === 'forward') {
              this.db
                .prepare(
                  'UPDATE sync_rules SET last_source_fingerprint = COALESCE(?, last_source_fingerprint), last_dest_fingerprint = COALESCE(?, last_dest_fingerprint) WHERE id = ?'
                )
                .run(srcLoaded.fingerprint, newDstFp, ruleId);
            } else if (newDstFp) {
              this.db
                .prepare('UPDATE sync_rules SET last_source_fingerprint = ? WHERE id = ?')
                .run(newDstFp, ruleId);
            }
          }
        } else {
          if (!legIncomplete) {
            log(`No mutations needed for leg "${leg.legName}"`);
            if (leg.legName === 'forward' && (srcLoaded.fingerprint || dstLoaded.fingerprint)) {
              this.db
                .prepare(
                  'UPDATE sync_rules SET last_source_fingerprint = COALESCE(?, last_source_fingerprint), last_dest_fingerprint = COALESCE(?, last_dest_fingerprint) WHERE id = ?'
                )
                .run(srcLoaded.fingerprint, dstLoaded.fingerprint, ruleId);
            }
          }
        }

        if (runStoppedByRateLimit) {
          break;
        }
      }

      if (runStoppedByRateLimit && addedCount === 0 && removedCount === 0) {
        failedCount += 1;
      }

      const finalStatus: SyncRunRecord['status'] =
        runStoppedByRateLimit && addedCount === 0 && removedCount === 0
          ? 'failed'
          : runStoppedByRateLimit || totalDeferredByBudget > 0 || (uncertainCount > 0 && addedCount === 0 && failedCount > 0)
            ? 'partial'
            : 'completed';

      const finishedAt = nowIso();
      this.db
        .prepare(
          `UPDATE sync_runs SET
            status = ?, finished_at = ?, total_scanned = ?, added_count = ?,
            removed_count = ?, uncertain_count = ?, unmatched_count = ?, failed_count = ?,
            snapshot_ids_json = ?, error_message = ?, logs_json = ?
           WHERE id = ?`
        )
        .run(
          finalStatus,
          finishedAt,
          totalScanned,
          addedCount,
          removedCount,
          uncertainCount,
          unmatchedCount,
          failedCount,
          JSON.stringify(snapshotIds),
          rateLimitNote,
          JSON.stringify(logs),
          runId
        );

      this.db
        .prepare('UPDATE sync_rules SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?')
        .run(finishedAt, finalStatus, finishedAt, ruleId);

      const reviewCount = uncertainCount + unmatchedCount;
      const newReviewItems = reviewSummaryItems.filter((item) => !prevUnresolved.has(item.key));
      const newReviewCount = newReviewItems.length;
      const hasChanges = addedCount > 0 || removedCount > 0 || newReviewCount > 0;
      const completedRun = this.getRun(runId)!;

      if (finalStatus === 'failed') {
        const errSummary = rateLimitNote ?? 'Sync failed';
        this.eventBus.emit('sync_failed', { runId, ruleId, ruleName: rule.name, error: errSummary });
        if (!dryRun && rule.notifyEvents.includes('sync_failed')) {
          await this.notifications.dispatch({
            event: 'sync_failed',
            title: `Sync Failed: ${rule.name}`,
            summary: errSummary,
            details: { Rule: rule.name, Trigger: trigger },
            timestamp: finishedAt,
          });
        }
        return completedRun;
      }

      this.eventBus.emit('sync_completed', {
        run: completedRun,
        ruleId,
        ruleName: rule.name,
        reviewCount: newReviewCount,
        totalReviewCount: reviewCount,
        hasChanges,
      });

      if (!dryRun) {
        if (hasChanges && rule.notifyEvents.includes('sync_completed')) {
          await this.notifications.dispatch({
            event: 'sync_completed',
            title: `Sync Completed: ${rule.name}`,
            summary: `Scanned ${totalScanned} track(s): +${addedCount} added, -${removedCount} removed, ${uncertainCount} uncertain, ${unmatchedCount} unmatched${
              totalDeferredByBudget > 0 ? `, ${totalDeferredByBudget} deferred by search budget` : ''
            }.`,
            details: {
              Rule: rule.name,
              Trigger: trigger,
              Added: addedCount,
              Uncertain: uncertainCount,
              Unmatched: unmatchedCount,
              Snapshots: snapshotIds.length,
            },
            timestamp: finishedAt,
          });
        }

        if (newReviewCount > 0 && rule.notifyEvents.includes('uncertain_matches')) {
          const preview = newReviewItems
            .slice(0, 10)
            .map((item) => {
              const suggestion = item.ai
                ? item.ai.decision === 'skip'
                  ? 'AI: Skip'
                  : `AI: Match -> ${item.ai.suggestedTrack?.title ?? 'review'}`
                : item.status;
              return `• ${item.title} (${item.artists}) [${suggestion}]`;
            })
            .join('\n');
          const more =
            newReviewItems.length > 10
              ? `\n...and ${newReviewItems.length - 10} more.`
              : '';
          await this.notifications.dispatch({
            event: 'uncertain_matches',
            title: `${newReviewCount} Track(s) Need Quick Decision`,
            summary: `Rule "${rule.name}" finished matching with ${newReviewCount} new unresolved track(s). Open Song Grid → Needs Review to Match or Skip:\n${preview}${more}`,
            details: {
              Rule: rule.name,
              Uncertain: uncertainCount,
              Unmatched: unmatchedCount,
            },
            timestamp: finishedAt,
          });
        }
      }

      return completedRun;
    } catch (err) {
      const errorMsg = formatErrorDetails(err);
      log(`ERROR: ${errorMsg}`);
      const finishedAt = nowIso();
      failedCount += 1;

      this.db
        .prepare(
          `UPDATE sync_runs SET
            status = 'failed', finished_at = ?, total_scanned = ?, added_count = ?,
            removed_count = ?, uncertain_count = ?, unmatched_count = ?, failed_count = ?,
            snapshot_ids_json = ?, error_message = ?, logs_json = ?
           WHERE id = ?`
        )
        .run(
          finishedAt,
          totalScanned,
          addedCount,
          removedCount,
          uncertainCount,
          unmatchedCount,
          failedCount,
          JSON.stringify(snapshotIds),
          errorMsg,
          JSON.stringify(logs),
          runId
        );

      this.db
        .prepare('UPDATE sync_rules SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?')
        .run(finishedAt, 'failed', finishedAt, ruleId);

      this.eventBus.emit('sync_failed', { runId, ruleId, ruleName: rule.name, error: errorMsg });

      if (rule.notifyEvents.includes('sync_failed')) {
        await this.notifications.dispatch({
          event: 'sync_failed',
          title: `Sync Failed: ${rule.name}`,
          summary: errorMsg,
          details: { Rule: rule.name, Trigger: trigger },
          timestamp: finishedAt,
        });
      }

      return this.getRun(runId)!;
    } finally {
      this.activeRuleRuns.delete(ruleId);
    }
  }

  async approveSongItem(
    itemId: string,
    destTrack: Track,
    syncNow = true
  ): Promise<{ itemId: string; status: SongSyncStatus; snapshotId?: string }> {
    const row = this.db
      .prepare('SELECT * FROM song_sync_items WHERE id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Song item not found: ${itemId}`);

    const ruleId = String(row.rule_id);
    const rule = this.getRule(ruleId);
    if (!rule) throw new Error(`Sync rule not found: ${ruleId}`);

    const legName = String(row.direction_leg) as 'forward' | 'reverse';
    const srcPlatform = row.source_platform as PlatformId;
    const srcTrackId = String(row.source_track_id);
    const dstAccountId = String(row.dest_account_id);
    const dstPlatform = row.dest_platform as PlatformId;

    const srcTrack: Track = {
      externalId: srcTrackId,
      platform: srcPlatform,
      title: String(row.source_title),
      artists: String(row.source_artists)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      album: String(row.source_album),
      durationMs: Number(row.source_duration_ms),
      isrc: row.source_isrc ? String(row.source_isrc) : undefined,
    };

    this.saveMapping(srcPlatform, srcTrackId, dstPlatform, destTrack, 'confident', 1.0, 'user', {
      matchReason: 'Manually approved by admin',
      expiresAt: null,
    });
    this.saveReverseMapping(dstPlatform, destTrack.externalId, srcPlatform, srcTrack, 1.0, 'user');

    let newStatus: SongSyncStatus = 'pending';
    let snapshotId: string | undefined;

    if (syncNow) {
      const targetType = legName === 'forward' ? rule.destTargetType : rule.sourceTargetType;
      const targetId = legName === 'forward' ? rule.destTargetId : rule.sourceTargetId;
      const targetName = legName === 'forward' ? rule.destTargetName : rule.sourceTargetName;

      const { account: dstAcct, ctx: dstCtx } =
        this.accountStore.getPluginAccountContext(dstAccountId);
      const dstPlugin = this.pluginManager.getEnabledPlugin(dstAcct.pluginId);

      const { tracks: currentDstTracks } = await this.getPlaylistTracksCached(
        dstAcct.id,
        dstPlugin,
        dstCtx,
        targetType,
        targetId
      );

      // MANDATORY PRE-MUTATION SNAPSHOT
      const snap = this.snapshotManager.createSnapshot({
        accountId: dstAcct.id,
        platform: dstAcct.pluginId,
        targetType,
        targetId,
        targetName,
        tracks: currentDstTracks,
        reason: 'pre_approve',
      });
      snapshotId = snap.id;

      const alreadyThere = currentDstTracks.some((t) => t.externalId === destTrack.externalId);
      if (!alreadyThere) {
        await dstPlugin.addTracks(dstCtx, targetId, targetType === 'liked', [destTrack.externalId]);
        try {
          const newFp = await dstPlugin.getPlaylistFingerprint(
            dstCtx,
            targetId,
            targetType === 'liked'
          );
          this.savePlaylistTracksCache(dstAcct.id, targetType, targetId, newFp, [
            ...currentDstTracks,
            destTrack,
          ]);
          const fpCol =
            legName === 'forward' ? 'last_dest_fingerprint' : 'last_source_fingerprint';
          this.db.prepare(`UPDATE sync_rules SET ${fpCol} = ? WHERE id = ?`).run(newFp, ruleId);
        } catch {
          this.invalidatePlaylistTracksCache(dstAcct.id, targetType, targetId);
        }
      }
      newStatus = 'synced';
    }

    this.db
      .prepare(
        `UPDATE song_sync_items
         SET dest_track_id = ?, dest_title = ?, dest_artists = ?, dest_album = ?,
             dest_duration_ms = ?, status = ?, confidence_score = 1.0,
             match_reason = 'Manually approved by admin', updated_at = ?
         WHERE id = ?`
      )
      .run(
        destTrack.externalId,
        destTrack.title,
        destTrack.artists.join(', '),
        destTrack.album,
        destTrack.durationMs,
        newStatus,
        nowIso(),
        itemId
      );

    return { itemId, status: newStatus, snapshotId };
  }

  skipSongItem(itemId: string): void {
    const row = this.db
      .prepare('SELECT * FROM song_sync_items WHERE id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Song item not found: ${itemId}`);

    this.db
      .prepare(
        `INSERT INTO track_mappings (
          source_platform, source_track_id, dest_platform, dest_track_id,
          dest_track_json, status, confidence_score, verified_by,
          match_reason, candidates_json, ai_suggestion_json, expires_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, 'skipped', NULL, 'user', 'Skipped by admin', NULL, NULL, NULL, ?)
        ON CONFLICT(source_platform, source_track_id, dest_platform)
        DO UPDATE SET
          status = 'skipped',
          verified_by = 'user',
          match_reason = excluded.match_reason,
          candidates_json = NULL,
          ai_suggestion_json = NULL,
          expires_at = NULL,
          updated_at = excluded.updated_at`
      )
      .run(
        String(row.source_platform),
        String(row.source_track_id),
        String(row.dest_platform),
        nowIso()
      );

    this.db
      .prepare(
        `UPDATE song_sync_items SET status = 'skipped', match_reason = 'Skipped by admin', updated_at = ? WHERE id = ?`
      )
      .run(nowIso(), itemId);
  }

  async retrySongItem(itemId: string): Promise<{ status: string; candidates: MatchCandidate[] }> {
    const row = this.db
      .prepare('SELECT * FROM song_sync_items WHERE id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Song item not found: ${itemId}`);

    const dstAccountId = String(row.dest_account_id);
    const { account: dstAcct, ctx: dstCtx } =
      this.accountStore.getPluginAccountContext(dstAccountId);
    const dstPlugin = this.pluginManager.getEnabledPlugin(dstAcct.pluginId);

    const srcTrack: Track = {
      externalId: String(row.source_track_id),
      platform: row.source_platform as PlatformId,
      title: String(row.source_title),
      artists: String(row.source_artists)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      album: String(row.source_album),
      durationMs: Number(row.source_duration_ms),
      isrc: row.source_isrc ? String(row.source_isrc) : undefined,
    };

    const itemRule = this.getRule(String(row.rule_id));
    const matchOpts: MatchOptions = {
      attributes: itemRule?.matchAttributes ?? DEFAULT_MATCH_ATTRIBUTES,
    };
    const searchRes = await this.searchWithCache(
      dstAcct.pluginId,
      dstCtx,
      dstPlugin,
      srcTrack,
      true,
      matchOpts
    );
    const candidates = searchRes.tracks;
    const result = matchTrack(srcTrack, candidates, matchOpts);

    if (result.status === 'confident' && result.bestMatch) {
      this.saveMapping(
        srcTrack.platform,
        srcTrack.externalId,
        dstAcct.pluginId,
        result.bestMatch.track,
        'confident',
        result.bestMatch.score.composite,
        'auto',
        { matchReason: result.reason, expiresAt: null }
      );
      this.saveReverseMapping(
        dstAcct.pluginId,
        result.bestMatch.track.externalId,
        srcTrack.platform,
        srcTrack,
        result.bestMatch.score.composite,
        'auto'
      );
    } else if (result.status === 'uncertain') {
      this.saveMapping(
        srcTrack.platform,
        srcTrack.externalId,
        dstAcct.pluginId,
        result.bestMatch?.track ?? null,
        'uncertain',
        result.bestMatch?.score.composite ?? null,
        'auto',
        {
          matchReason: result.reason,
          candidates: result.candidates,
          expiresAt: new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString(),
        }
      );
    } else {
      this.saveMapping(
        srcTrack.platform,
        srcTrack.externalId,
        dstAcct.pluginId,
        null,
        'unmatched',
        result.candidates[0]?.score.composite ?? 0,
        'auto',
        {
          matchReason: result.reason,
          candidates: result.candidates,
          expiresAt: new Date(Date.now() + MATCH_NEGATIVE_CACHE_TTL_MS).toISOString(),
        }
      );
    }

    const status: SongSyncStatus =
      result.status === 'confident'
        ? 'pending'
        : result.status === 'uncertain'
          ? 'uncertain'
          : 'unmatched';

    this.db
      .prepare(
        `UPDATE song_sync_items SET
          dest_track_id = ?, dest_title = ?, dest_artists = ?, dest_album = ?,
          dest_duration_ms = ?, status = ?, confidence_score = ?,
          match_reason = ?, candidates_json = ?, ai_suggestion_json = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(
        result.bestMatch?.track.externalId ?? null,
        result.bestMatch?.track.title ?? null,
        result.bestMatch?.track.artists.join(', ') ?? null,
        result.bestMatch?.track.album ?? null,
        result.bestMatch?.track.durationMs ?? null,
        status,
        result.bestMatch?.score.composite ?? null,
        result.reason,
        JSON.stringify(result.candidates),
        nowIso(),
        itemId
      );

    return { status, candidates: result.candidates };
  }

  async restoreSnapshot(
    snapshotId: string
  ): Promise<{ preRestoreSnapshotId: string; addedCount: number; removedCount: number }> {
    const snap = this.snapshotManager.getSnapshot(snapshotId);
    if (!snap) throw new Error(`Snapshot not found: ${snapshotId}`);

    const { account, ctx } = this.accountStore.getPluginAccountContext(snap.accountId);
    const plugin = this.pluginManager.getEnabledPlugin(account.pluginId);

    const isLiked = snap.targetType === 'liked';
    const { tracks: currentTracks } = await this.getPlaylistTracksCached(
      account.id,
      plugin,
      ctx,
      snap.targetType,
      snap.targetId
    );

    // Mandatory pre-restore snapshot
    const preRestore = this.snapshotManager.createSnapshot({
      accountId: account.id,
      platform: account.pluginId,
      targetType: snap.targetType,
      targetId: snap.targetId,
      targetName: snap.targetName,
      tracks: currentTracks,
      reason: 'pre_restore',
    });

    const targetTracks = snap.tracks ?? [];
    const currentIds = new Set(currentTracks.map((t) => t.externalId));
    const targetIds = new Set(targetTracks.map((t) => t.externalId));

    const toAdd = targetTracks
      .filter((t) => !currentIds.has(t.externalId))
      .map((t) => t.externalId);
    const toRemove = currentTracks
      .filter((t) => !targetIds.has(t.externalId))
      .map((t) => t.externalId);

    if (toAdd.length > 0) {
      await plugin.addTracks(ctx, snap.targetId, isLiked, toAdd);
    }
    if (toRemove.length > 0) {
      await plugin.removeTracks(ctx, snap.targetId, isLiked, toRemove);
    }
    if (toAdd.length > 0 || toRemove.length > 0) {
      this.invalidatePlaylistTracksCache(account.id, snap.targetType, snap.targetId);
    }

    this.eventBus.emit('snapshot_restored', {
      snapshotId,
      preRestoreSnapshotId: preRestore.id,
      addedCount: toAdd.length,
      removedCount: toRemove.length,
    });

    return {
      preRestoreSnapshotId: preRestore.id,
      addedCount: toAdd.length,
      removedCount: toRemove.length,
    };
  }

  private async searchWithCache(
    platform: PlatformId,
    ctx: ReturnType<AccountStore['getPluginAccountContext']>['ctx'],
    plugin: ReturnType<PluginManager['getEnabledPlugin']>,
    srcTrack: Track,
    bypassCache = false,
    matchOpts?: MatchOptions,
    searchBudget?: { used: number; limit: number }
  ): Promise<{ tracks: Track[]; fromCache: boolean; budgetExhausted?: boolean }> {
    const queries = buildSearchQueries(srcTrack);
    const cacheKey = `${platform}:${normalizeBaseText(queries[0] ?? srcTrack.title)}`;

    if (!bypassCache) {
      const cached = this.db
        .prepare('SELECT results_json, expires_at FROM track_search_cache WHERE cache_key = ?')
        .get(cacheKey) as { results_json: string; expires_at: string } | undefined;
      if (cached && cached.expires_at > nowIso()) {
        return { tracks: JSON.parse(cached.results_json) as Track[], fromCache: true };
      }
    }

    if (searchBudget && searchBudget.limit > 0 && searchBudget.used >= searchBudget.limit) {
      return { tracks: [], fromCache: false, budgetExhausted: true };
    }

    const maxQueries = platform === 'spotify' ? 1 : 2;
    const merged = new Map<string, Track>();
    for (let i = 0; i < Math.min(queries.length, maxQueries); i++) {
      if (searchBudget && searchBudget.limit > 0 && searchBudget.used >= searchBudget.limit) {
        break;
      }
      const q = queries[i]!;
      if (searchBudget) {
        searchBudget.used += 1;
      }
      let results: Track[];
      try {
        results = await plugin.searchTracks(ctx, q, 10);
      } catch (err) {
        throw new Error(
          `Search failed for "${srcTrack.title}" on ${platform}: ${formatErrorDetails(err)}`,
          { cause: err }
        );
      }
      for (const r of results) {
        if (!merged.has(r.externalId)) merged.set(r.externalId, r);
      }
      // If first query already yields a confident match, skip second search to save API quota
      if (i === 0 && results.length > 0) {
        const quickCheck = matchTrack(srcTrack, results, matchOpts);
        if (quickCheck.status === 'confident') break;
      }
    }

    const list = Array.from(merged.values());
    const expiresAt = new Date(Date.now() + SEARCH_CACHE_TTL_MS).toISOString();
    this.db
      .prepare(
        `INSERT INTO track_search_cache (cache_key, platform, results_json, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET results_json = excluded.results_json, expires_at = excluded.expires_at`
      )
      .run(cacheKey, platform, JSON.stringify(list), expiresAt);

    return { tracks: list, fromCache: false };
  }

  private async getPlaylistTracksCached(
    accountId: string,
    plugin: ReturnType<PluginManager['getEnabledPlugin']>,
    ctx: ReturnType<AccountStore['getPluginAccountContext']>['ctx'],
    targetType: SyncTargetType,
    targetId: string,
    knownFp?: string | null
  ): Promise<{ tracks: Track[]; fingerprint: string | null; fromCache: boolean }> {
    let fp = knownFp || null;
    if (!fp) {
      try {
        fp = await plugin.getPlaylistFingerprint(ctx, targetId, targetType === 'liked');
      } catch {
        fp = null;
      }
    }

    if (fp) {
      const cached = this.db
        .prepare(
          `SELECT fingerprint, tracks_json, expires_at FROM playlist_tracks_cache
           WHERE account_id = ? AND target_type = ? AND target_id = ?`
        )
        .get(accountId, targetType, targetId) as
        | { fingerprint: string; tracks_json: string; expires_at: string }
        | undefined;
      if (cached && cached.fingerprint === fp && cached.expires_at > nowIso()) {
        return {
          tracks: JSON.parse(cached.tracks_json) as Track[],
          fingerprint: fp,
          fromCache: true,
        };
      }
    }

    const tracks = await plugin.getPlaylistTracks(ctx, targetId, targetType === 'liked');
    if (fp) {
      this.savePlaylistTracksCache(accountId, targetType, targetId, fp, tracks);
    }
    return { tracks, fingerprint: fp, fromCache: false };
  }

  private savePlaylistTracksCache(
    accountId: string,
    targetType: SyncTargetType,
    targetId: string,
    fingerprint: string,
    tracks: Track[]
  ): void {
    const now = nowIso();
    const expiresAt = new Date(Date.now() + PLAYLIST_TRACKS_CACHE_TTL_MS).toISOString();
    this.db
      .prepare(
        `INSERT INTO playlist_tracks_cache (
          account_id, target_type, target_id, fingerprint, tracks_json, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, target_type, target_id) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          tracks_json = excluded.tracks_json,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at`
      )
      .run(accountId, targetType, targetId, fingerprint, JSON.stringify(tracks), now, expiresAt);
  }

  private invalidatePlaylistTracksCache(
    accountId: string,
    targetType: SyncTargetType,
    targetId: string
  ): void {
    this.db
      .prepare(
        'DELETE FROM playlist_tracks_cache WHERE account_id = ? AND target_type = ? AND target_id = ?'
      )
      .run(accountId, targetType, targetId);
  }

  private saveMapping(
    srcPlatform: PlatformId,
    srcTrackId: string,
    dstPlatform: PlatformId,
    dstTrack: Track | null,
    status: string,
    score: number | null,
    verifiedBy: string,
    opts?: {
      matchReason?: string | null;
      candidates?: MatchCandidate[];
      aiSuggestion?: AiMatchSuggestion | null;
      aiCandidatesHash?: string | null;
      expiresAt?: string | null;
    }
  ): void {
    this.db
      .prepare(
        `INSERT INTO track_mappings (
          source_platform, source_track_id, dest_platform, dest_track_id,
          dest_track_json, status, confidence_score, verified_by,
          match_reason, candidates_json, ai_suggestion_json, ai_candidates_hash, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_platform, source_track_id, dest_platform)
        DO UPDATE SET
          dest_track_id = excluded.dest_track_id,
          dest_track_json = excluded.dest_track_json,
          status = excluded.status,
          confidence_score = excluded.confidence_score,
          verified_by = excluded.verified_by,
          match_reason = excluded.match_reason,
          candidates_json = excluded.candidates_json,
          ai_suggestion_json = excluded.ai_suggestion_json,
          ai_candidates_hash = excluded.ai_candidates_hash,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at`
      )
      .run(
        srcPlatform,
        srcTrackId,
        dstPlatform,
        dstTrack?.externalId ?? null,
        dstTrack ? JSON.stringify(dstTrack) : null,
        status,
        score,
        verifiedBy,
        opts?.matchReason ?? null,
        opts?.candidates ? JSON.stringify(opts.candidates) : null,
        opts?.aiSuggestion ? JSON.stringify(opts.aiSuggestion) : null,
        opts?.aiCandidatesHash ?? null,
        opts?.expiresAt ?? null,
        nowIso()
      );
  }

  private saveReverseMapping(
    srcPlatform: PlatformId,
    srcTrackId: string,
    dstPlatform: PlatformId,
    dstTrack: Track,
    score: number,
    verifiedBy: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO track_mappings (
          source_platform, source_track_id, dest_platform, dest_track_id,
          dest_track_json, status, confidence_score, verified_by,
          match_reason, candidates_json, ai_suggestion_json, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'confident', ?, ?, NULL, NULL, NULL, NULL, ?)
        ON CONFLICT(source_platform, source_track_id, dest_platform) DO NOTHING`
      )
      .run(
        srcPlatform,
        srcTrackId,
        dstPlatform,
        dstTrack.externalId,
        JSON.stringify(dstTrack),
        score,
        verifiedBy,
        nowIso()
      );
  }

  private upsertSongSyncItem(input: {
    ruleId: string;
    legName: 'forward' | 'reverse';
    srcAccountId: string;
    srcPlatform: PlatformId;
    srcTrack: Track;
    dstAccountId: string;
    dstPlatform: PlatformId;
    dstTrack: Track | null;
    status: SongSyncStatus;
    confidenceScore: number | null;
    matchReason: string;
    candidates: MatchCandidate[];
    aiSuggestion?: AiMatchSuggestion | null;
    runId: string;
  }): void {
    const id = crypto.randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO song_sync_items (
          id, rule_id, direction_leg, source_account_id, source_platform, source_track_id,
          source_title, source_artists, source_album, source_duration_ms, source_isrc,
          dest_account_id, dest_platform, dest_track_id, dest_title, dest_artists, dest_album,
          dest_duration_ms, status, confidence_score, match_reason, candidates_json,
          ai_suggestion_json, last_run_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rule_id, direction_leg, source_track_id)
        DO UPDATE SET
          source_title = excluded.source_title,
          source_artists = excluded.source_artists,
          source_album = excluded.source_album,
          source_duration_ms = excluded.source_duration_ms,
          dest_track_id = excluded.dest_track_id,
          dest_title = excluded.dest_title,
          dest_artists = excluded.dest_artists,
          dest_album = excluded.dest_album,
          dest_duration_ms = excluded.dest_duration_ms,
          status = excluded.status,
          confidence_score = excluded.confidence_score,
          match_reason = excluded.match_reason,
          candidates_json = excluded.candidates_json,
          ai_suggestion_json = excluded.ai_suggestion_json,
          last_run_id = excluded.last_run_id,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.ruleId,
        input.legName,
        input.srcAccountId,
        input.srcPlatform,
        input.srcTrack.externalId,
        input.srcTrack.title,
        input.srcTrack.artists.join(', '),
        input.srcTrack.album,
        input.srcTrack.durationMs,
        input.srcTrack.isrc ?? null,
        input.dstAccountId,
        input.dstPlatform,
        input.dstTrack?.externalId ?? null,
        input.dstTrack?.title ?? null,
        input.dstTrack?.artists.join(', ') ?? null,
        input.dstTrack?.album ?? null,
        input.dstTrack?.durationMs ?? null,
        input.status,
        input.confidenceScore,
        input.matchReason,
        JSON.stringify(input.candidates),
        input.aiSuggestion ? JSON.stringify(input.aiSuggestion) : null,
        input.runId,
        now
      );
  }

  private mapRule(row: Record<string, unknown>): SyncRuleRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      enabled: Number(row.enabled) === 1,
      sourceAccountId: String(row.source_account_id),
      sourceTargetType: row.source_target_type as SyncTargetType,
      sourceTargetId: String(row.source_target_id),
      sourceTargetName: String(row.source_target_name),
      destAccountId: String(row.dest_account_id),
      destTargetType: row.dest_target_type as SyncTargetType,
      destTargetId: String(row.dest_target_id),
      destTargetName: String(row.dest_target_name),
      direction: row.direction as SyncDirection,
      scheduleMode: row.schedule_mode as SyncScheduleMode,
      cronExpression: row.cron_expression ? String(row.cron_expression) : null,
      autoPollMinutes: Number(row.auto_poll_minutes),
      allowDeletions: Number(row.allow_deletions) === 1,
      maxDeleteRatio: Number(row.max_delete_ratio),
      syncExisting: row.sync_existing === undefined || row.sync_existing === null ? true : Number(row.sync_existing) === 1,
      baselineTrackIds: row.baseline_track_ids_json
        ? (JSON.parse(String(row.baseline_track_ids_json)) as { source?: string[]; dest?: string[] })
        : null,
      notifyEvents: row.notify_events_json
        ? (JSON.parse(String(row.notify_events_json)) as NotificationEventType[])
        : DEFAULT_RULE_NOTIFY_EVENTS,
      matchAttributes: row.match_attributes_json
        ? (JSON.parse(String(row.match_attributes_json)) as MatchAttribute[])
        : DEFAULT_MATCH_ATTRIBUTES,
      aiMatchEnabled: Number(row.ai_match_enabled ?? 0) === 1,
      lastSourceFingerprint: row.last_source_fingerprint ? String(row.last_source_fingerprint) : null,
      lastDestFingerprint: row.last_dest_fingerprint ? String(row.last_dest_fingerprint) : null,
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      lastStatus: row.last_status ? String(row.last_status) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapRun(row: Record<string, unknown>): SyncRunRecord {
    return {
      id: String(row.id),
      ruleId: String(row.rule_id),
      trigger: row.trigger as 'manual' | 'timer' | 'auto',
      dryRun: Number(row.dry_run) === 1,
      status: row.status as SyncRunRecord['status'],
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      totalScanned: Number(row.total_scanned ?? 0),
      addedCount: Number(row.added_count ?? 0),
      removedCount: Number(row.removed_count ?? 0),
      uncertainCount: Number(row.uncertain_count ?? 0),
      unmatchedCount: Number(row.unmatched_count ?? 0),
      failedCount: Number(row.failed_count ?? 0),
      snapshotIds: JSON.parse(String(row.snapshot_ids_json ?? '[]')) as string[],
      errorMessage: row.error_message ? String(row.error_message) : null,
      logs: JSON.parse(String(row.logs_json ?? '[]')) as string[],
    };
  }
}
