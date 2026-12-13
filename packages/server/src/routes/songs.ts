import type { FastifyInstance } from 'fastify';
import type { AiMatchSuggestion, MatchCandidate, Track } from '@msync/shared';
import type { AppDatabase } from '../db/database.js';
import type { SyncEngine } from '../sync/engine.js';

const SORT_COLUMNS: Record<string, string> = {
  updated_at: 'updated_at',
  source_title: 'source_title',
  source_artists: 'source_artists',
  status: 'status',
  confidence_score: 'confidence_score',
  source_duration_ms: 'source_duration_ms',
};

export function registerSongRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    syncEngine: SyncEngine;
  }
): void {
  app.get<{
    Querystring: {
      status?: string;
      ruleId?: string;
      platform?: string;
      q?: string;
      sortBy?: string;
      sortDir?: string;
      limit?: string;
      offset?: string;
    };
  }>('/api/songs', async (request) => {
    const { status, ruleId, platform, q, sortBy, sortDir } = request.query;
    const limit = Math.min(Math.max(Number(request.query.limit ?? 500), 1), 2000);
    const offset = Math.max(Number(request.query.offset ?? 0), 0);

    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (status && status !== 'all') {
      if (status === 'review') {
        clauses.push("status IN ('uncertain', 'unmatched')");
      } else {
        clauses.push('status = ?');
        params.push(status);
      }
    }
    if (ruleId && ruleId !== 'all') {
      clauses.push('rule_id = ?');
      params.push(ruleId);
    }
    if (platform && platform !== 'all') {
      clauses.push('(source_platform = ? OR dest_platform = ?)');
      params.push(platform, platform);
    }
    if (q && q.trim()) {
      const like = `%${q.trim()}%`;
      clauses.push(
        '(source_title LIKE ? OR source_artists LIKE ? OR source_album LIKE ? OR dest_title LIKE ? OR dest_artists LIKE ?)'
      );
      params.push(like, like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderCol = SORT_COLUMNS[sortBy ?? 'updated_at'] ?? 'updated_at';
    const orderDir = sortDir === 'asc' ? 'ASC' : 'DESC';

    const rows = deps.db
      .prepare(
        `SELECT * FROM song_sync_items ${where}
         ORDER BY ${orderCol} ${orderDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    const totalRow = deps.db
      .prepare(`SELECT COUNT(*) as total FROM song_sync_items ${where}`)
      .get(...params) as { total: number };

    const countsRows = deps.db
      .prepare('SELECT status, COUNT(*) as count FROM song_sync_items GROUP BY status')
      .all() as Array<{ status: string; count: number }>;

    const counts: Record<string, number> = {
      all: 0,
      review: 0,
      synced: 0,
      uncertain: 0,
      unmatched: 0,
      pending: 0,
      failed: 0,
      skipped: 0,
    };
    for (const c of countsRows) {
      counts[c.status] = Number(c.count);
      counts.all += Number(c.count);
    }
    counts.review = (counts.uncertain ?? 0) + (counts.unmatched ?? 0);

    const items = rows.map((row) => ({
      id: String(row.id),
      ruleId: String(row.rule_id),
      directionLeg: String(row.direction_leg),
      sourceAccountId: String(row.source_account_id),
      sourcePlatform: String(row.source_platform),
      sourceTrackId: String(row.source_track_id),
      sourceTitle: String(row.source_title),
      sourceArtists: String(row.source_artists),
      sourceAlbum: String(row.source_album),
      sourceDurationMs: Number(row.source_duration_ms),
      sourceIsrc: row.source_isrc ? String(row.source_isrc) : null,
      destAccountId: String(row.dest_account_id),
      destPlatform: String(row.dest_platform),
      destTrackId: row.dest_track_id ? String(row.dest_track_id) : null,
      destTitle: row.dest_title ? String(row.dest_title) : null,
      destArtists: row.dest_artists ? String(row.dest_artists) : null,
      destAlbum: row.dest_album ? String(row.dest_album) : null,
      destDurationMs: row.dest_duration_ms !== null ? Number(row.dest_duration_ms) : null,
      status: String(row.status),
      confidenceScore: row.confidence_score !== null ? Number(row.confidence_score) : null,
      matchReason: row.match_reason ? String(row.match_reason) : null,
      candidates: row.candidates_json
        ? (JSON.parse(String(row.candidates_json)) as MatchCandidate[])
        : [],
      aiSuggestion: row.ai_suggestion_json
        ? (JSON.parse(String(row.ai_suggestion_json)) as AiMatchSuggestion)
        : null,
      lastRunId: row.last_run_id ? String(row.last_run_id) : null,
      updatedAt: String(row.updated_at),
    }));

    return {
      items,
      total: Number(totalRow.total),
      counts,
    };
  });

  app.post<{
    Params: { id: string };
    Body: { destTrack?: Track; syncNow?: boolean };
  }>('/api/songs/:id/approve', async (request, reply) => {
    const destTrack = request.body?.destTrack;
    if (!destTrack?.externalId) {
      return reply.code(400).send({ error: 'destTrack is required' });
    }
    try {
      const result = await deps.syncEngine.approveSongItem(
        request.params.id,
        destTrack,
        request.body?.syncNow !== false
      );
      return result;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/songs/:id/skip', async (request, reply) => {
    try {
      deps.syncEngine.skipSongItem(request.params.id);
      return { ok: true };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/songs/:id/retry', async (request, reply) => {
    try {
      return await deps.syncEngine.retrySongItem(request.params.id);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
