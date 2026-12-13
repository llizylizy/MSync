import type { FastifyInstance } from 'fastify';
import type { SnapshotManager } from '../snapshots/manager.js';
import type { SyncEngine } from '../sync/engine.js';

export function registerSnapshotRoutes(
  app: FastifyInstance,
  deps: {
    snapshotManager: SnapshotManager;
    syncEngine: SyncEngine;
  }
): void {
  app.get<{ Querystring: { accountId?: string; platform?: string; limit?: string } }>(
    '/api/snapshots',
    async (request) => {
      const snapshots = deps.snapshotManager.listSnapshots({
        accountId: request.query.accountId,
        platform: request.query.platform,
        limit: request.query.limit ? Number(request.query.limit) : 100,
      });
      return { snapshots };
    }
  );

  app.get<{ Params: { id: string } }>('/api/snapshots/:id', async (request, reply) => {
    const snapshot = deps.snapshotManager.getSnapshot(request.params.id);
    if (!snapshot) return reply.code(404).send({ error: 'Snapshot not found' });
    return { snapshot };
  });

  app.get<{ Params: { id: string } }>('/api/snapshots/:id/export', async (request, reply) => {
    const snapshot = deps.snapshotManager.getSnapshot(request.params.id);
    if (!snapshot) return reply.code(404).send({ error: 'Snapshot not found' });
    reply.header(
      'Content-Disposition',
      `attachment; filename="msync-snapshot-${snapshot.platform}-${snapshot.id.slice(0, 8)}.json"`
    );
    return snapshot;
  });

  app.post<{ Params: { id: string } }>(
    '/api/snapshots/:id/restore',
    async (request, reply) => {
      try {
        const result = await deps.syncEngine.restoreSnapshot(request.params.id);
        return result;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );
}
