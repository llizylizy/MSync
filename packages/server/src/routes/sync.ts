import type { FastifyInstance } from 'fastify';
import type {
  MatchAttribute,
  NotificationEventType,
  SyncDirection,
  SyncScheduleMode,
  SyncTargetType,
} from '@msync/shared';
import type { SyncEngine } from '../sync/engine.js';
import type { SyncScheduler } from '../sync/scheduler.js';

export function registerSyncRoutes(
  app: FastifyInstance,
  deps: {
    syncEngine: SyncEngine;
    scheduler: SyncScheduler;
  }
): void {
  app.get('/api/sync-rules', async () => {
    return {
      rules: deps.syncEngine.listRules().map((r) => ({
        ...r,
        running: deps.syncEngine.isRuleRunning(r.id),
      })),
    };
  });

  app.post<{
    Body: {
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
    };
  }>('/api/sync-rules', async (request, reply) => {
    const b = request.body;
    if (!b?.name || !b.sourceAccountId || !b.destAccountId || !b.sourceTargetId || !b.destTargetId) {
      return reply.code(400).send({ error: 'Missing required sync rule fields' });
    }
    const rule = deps.syncEngine.createRule(b);
    deps.scheduler.reload();
    return { rule };
  });

  app.put<{
    Params: { id: string };
    Body: Record<string, unknown>;
  }>('/api/sync-rules/:id', async (request, reply) => {
    try {
      const rule = deps.syncEngine.updateRule(request.params.id, request.body as never);
      deps.scheduler.reload();
      return { rule };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/sync-rules/:id', async (request, reply) => {
    const deleted = deps.syncEngine.deleteRule(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Sync rule not found' });
    }
    deps.scheduler.reload();
    return { ok: true };
  });

  app.post<{
    Params: { id: string };
    Body: { dryRun?: boolean };
  }>('/api/sync-rules/:id/run', async (request, reply) => {
    try {
      const run = await deps.syncEngine.runSyncRule(request.params.id, {
        trigger: 'manual',
        dryRun: Boolean(request.body?.dryRun),
      });
      return { run };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get<{ Querystring: { ruleId?: string; limit?: string } }>(
    '/api/sync-runs',
    async (request) => {
      const limit = Math.min(Math.max(Number(request.query.limit ?? 50), 1), 200);
      return { runs: deps.syncEngine.listRuns(request.query.ruleId, limit) };
    }
  );

  app.get<{ Params: { id: string } }>('/api/sync-runs/:id', async (request, reply) => {
    const run = deps.syncEngine.getRun(request.params.id);
    if (!run) return reply.code(404).send({ error: 'Sync run not found' });
    return { run };
  });
}
