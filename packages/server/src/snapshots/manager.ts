import crypto from 'node:crypto';
import type { PlatformId, SnapshotReason, SyncTargetType, Track } from '@msync/shared';
import { nowIso, type AppDatabase } from '../db/database.js';

export class SnapshotFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotFailedError';
  }
}

export interface SnapshotRecord {
  id: string;
  accountId: string;
  platform: PlatformId;
  targetType: SyncTargetType;
  targetId: string;
  targetName: string;
  syncRunId: string | null;
  reason: SnapshotReason;
  trackCount: number;
  checksum: string;
  createdAt: string;
  tracks?: Track[];
}

export interface CreateSnapshotInput {
  accountId: string;
  platform: PlatformId;
  targetType: SyncTargetType;
  targetId: string;
  targetName: string;
  tracks: Track[];
  syncRunId?: string | null;
  reason: SnapshotReason;
}

export class SnapshotManager {
  constructor(private readonly db: AppDatabase) {}

  createSnapshot(input: CreateSnapshotInput): SnapshotRecord {
    const id = crypto.randomUUID();
    const createdAt = nowIso();
    const tracksJson = JSON.stringify(input.tracks);
    const checksum = crypto.createHash('sha256').update(tracksJson).digest('hex');

    try {
      this.db
        .prepare(
          `INSERT INTO snapshots (
            id, account_id, platform, target_type, target_id, target_name,
            sync_run_id, reason, track_count, checksum, tracks_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.accountId,
          input.platform,
          input.targetType,
          input.targetId,
          input.targetName,
          input.syncRunId ?? null,
          input.reason,
          input.tracks.length,
          checksum,
          tracksJson,
          createdAt
        );

      const verified = this.db
        .prepare('SELECT id, checksum FROM snapshots WHERE id = ?')
        .get(id) as { id: string; checksum: string } | undefined;

      if (!verified || verified.checksum !== checksum) {
        throw new SnapshotFailedError('Snapshot verification readback mismatch');
      }

      return {
        id,
        accountId: input.accountId,
        platform: input.platform,
        targetType: input.targetType,
        targetId: input.targetId,
        targetName: input.targetName,
        syncRunId: input.syncRunId ?? null,
        reason: input.reason,
        trackCount: input.tracks.length,
        checksum,
        createdAt,
      };
    } catch (err) {
      if (err instanceof SnapshotFailedError) throw err;
      throw new SnapshotFailedError(
        `Failed to create mandatory snapshot: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  listSnapshots(filters?: { accountId?: string; platform?: string; limit?: number }): SnapshotRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filters?.accountId) {
      clauses.push('account_id = ?');
      params.push(filters.accountId);
    }
    if (filters?.platform) {
      clauses.push('platform = ?');
      params.push(filters.platform);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 500);
    const rows = this.db
      .prepare(
        `SELECT id, account_id, platform, target_type, target_id, target_name,
                sync_run_id, reason, track_count, checksum, created_at
         FROM snapshots ${where}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, limit) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: String(row.id),
      accountId: String(row.account_id),
      platform: row.platform as PlatformId,
      targetType: row.target_type as SyncTargetType,
      targetId: String(row.target_id),
      targetName: String(row.target_name),
      syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
      reason: row.reason as SnapshotReason,
      trackCount: Number(row.track_count),
      checksum: String(row.checksum),
      createdAt: String(row.created_at),
    }));
  }

  getSnapshot(id: string): SnapshotRecord | null {
    const row = this.db
      .prepare('SELECT * FROM snapshots WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      platform: row.platform as PlatformId,
      targetType: row.target_type as SyncTargetType,
      targetId: String(row.target_id),
      targetName: String(row.target_name),
      syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
      reason: row.reason as SnapshotReason,
      trackCount: Number(row.track_count),
      checksum: String(row.checksum),
      createdAt: String(row.created_at),
      tracks: JSON.parse(String(row.tracks_json)) as Track[],
    };
  }
}
