import type { FastifyInstance } from 'fastify';
import type { AccountStore } from '../accounts/store.js';
import type { AppDatabase } from '../db/database.js';
import type { EventBus } from '../events/bus.js';
import type { PluginManager } from '../plugins/manager.js';
import type { SyncEngine } from '../sync/engine.js';
import type { SyncScheduler } from '../sync/scheduler.js';

export function registerDashboardRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    pluginManager: PluginManager;
    accountStore: AccountStore;
    syncEngine: SyncEngine;
    scheduler: SyncScheduler;
    eventBus: EventBus;
  }
): void {
  app.get('/api/dashboard', async () => {
    const plugins = deps.pluginManager.listPlugins();
    const accounts = deps.accountStore.listAccounts();
    const rules = deps.syncEngine.listRules();
    const recentRuns = deps.syncEngine.listRuns(undefined, 15);
    const rateLimiters = deps.pluginManager.getRateLimiterStats();
    const upcomingRuns = deps.scheduler.getUpcomingRuns();

    const statusCountsRows = deps.db
      .prepare('SELECT status, COUNT(*) as count FROM song_sync_items GROUP BY status')
      .all() as Array<{ status: string; count: number }>;

    const songStats: Record<string, number> = {
      synced: 0,
      pending: 0,
      uncertain: 0,
      unmatched: 0,
      failed: 0,
      skipped: 0,
    };
    let totalSongs = 0;
    for (const row of statusCountsRows) {
      songStats[row.status] = Number(row.count);
      totalSongs += Number(row.count);
    }

    const snapCountRow = deps.db
      .prepare('SELECT COUNT(*) as count FROM snapshots')
      .get() as { count: number };

    return {
      kpis: {
        enabledPlugins: plugins.filter((p) => p.enabled).length,
        totalPlugins: plugins.length,
        connectedAccounts: accounts.filter((a) => a.status === 'connected').length,
        totalAccounts: accounts.length,
        activeRules: rules.filter((r) => r.enabled).length,
        totalRules: rules.length,
        totalSongs,
        syncedSongs: songStats.synced,
        uncertainSongs: songStats.uncertain,
        unmatchedSongs: songStats.unmatched,
        totalSnapshots: Number(snapCountRow.count),
      },
      songStats,
      plugins: plugins.map((p) => ({
        id: p.id,
        name: p.manifest.name,
        ready: p.manifest.ready,
        enabled: p.enabled,
      })),
      rateLimiters,
      recentRuns,
      upcomingRuns,
    };
  });

  const activeStreams = new Set<() => void>();

  app.addHook('onClose', async () => {
    for (const closeStream of activeStreams) {
      closeStream();
    }
    activeStreams.clear();
  });

  app.get('/api/events', async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    const writeEvent = (eventName: string, payload: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    writeEvent('connected', { timestamp: new Date().toISOString() });

    const unsubscribe = deps.eventBus.subscribe((evt) => {
      writeEvent(evt.type, evt);
    });

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      }
    }, 25_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      activeStreams.delete(cleanup);
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    activeStreams.add(cleanup);
    request.raw.on('close', cleanup);

    return reply;
  });
}
