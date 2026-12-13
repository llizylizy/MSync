import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { MusicPlatformPlugin } from '@msync/shared';
import { createNeteasePlugin } from '@msync/plugin-netease';
import { createQQMusicPlugin } from '@msync/plugin-qq-music';
import { createSpotifyPlugin } from '@msync/plugin-spotify';
import { createYouTubeMusicPlugin } from '@msync/plugin-youtube-music';
import { AccountStore } from './accounts/store.js';
import { Vault } from './crypto/vault.js';
import { openDatabase, type AppDatabase } from './db/database.js';
import { EventBus } from './events/bus.js';
import { AiConfigStore } from './matching/ai-matcher.js';
import { NotificationManager } from './notifications/registry.js';
import { PluginManager } from './plugins/manager.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { getSessionToken, isValidSession, registerAuthRoutes } from './routes/auth.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerPluginRoutes } from './routes/plugins.js';
import { registerSnapshotRoutes } from './routes/snapshots.js';
import { registerSongRoutes } from './routes/songs.js';
import { registerSyncRoutes } from './routes/sync.js';
import { SnapshotManager } from './snapshots/manager.js';
import { SyncEngine } from './sync/engine.js';
import { SyncScheduler } from './sync/scheduler.js';

export interface BuildAppOptions {
  dataDir?: string;
  dbPath?: string;
  plugins?: MusicPlatformPlugin[];
  enableScheduler?: boolean;
  serveStatic?: boolean;
  logger?: boolean;
}

export interface AppContext {
  app: FastifyInstance;
  db: AppDatabase;
  vault: Vault;
  eventBus: EventBus;
  notifications: NotificationManager;
  aiConfigStore: AiConfigStore;
  pluginManager: PluginManager;
  accountStore: AccountStore;
  snapshotManager: SnapshotManager;
  syncEngine: SyncEngine;
  scheduler: SyncScheduler;
  close: () => Promise<void>;
}

const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/auth/status',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/plugins/spotify/oauth/callback',
]);

export async function buildApp(options: BuildAppOptions = {}): Promise<AppContext> {
  const dataDir = options.dataDir ?? process.env.MSYNC_DATA_DIR ?? path.resolve(process.cwd(), 'data');
  const dbPath = options.dbPath ?? path.join(dataDir, 'msync.db');

  const vault = Vault.fromDataDir(dataDir);
  const db = openDatabase(dbPath);
  const eventBus = new EventBus();
  const notifications = new NotificationManager(db, vault);
  const pluginManager = new PluginManager(db, vault, eventBus, notifications);

  const pluginsToRegister = options.plugins ?? [
    createNeteasePlugin(),
    createSpotifyPlugin(),
    createYouTubeMusicPlugin(),
    createQQMusicPlugin(),
  ];
  for (const plugin of pluginsToRegister) {
    pluginManager.register(plugin);
  }
  await pluginManager.initEnabledFromDb();

  const accountStore = new AccountStore(db, vault);
  const snapshotManager = new SnapshotManager(db);
  const aiConfigStore = new AiConfigStore(db, vault);
  const syncEngine = new SyncEngine(
    db,
    pluginManager,
    accountStore,
    snapshotManager,
    notifications,
    eventBus,
    aiConfigStore
  );
  syncEngine.recoverStaleRuns();
  const scheduler = new SyncScheduler(syncEngine, pluginManager, accountStore);
  if (options.enableScheduler !== false) {
    scheduler.start();
  }

  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cookie);
  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  app.get('/api/health', async () => ({
    ok: true,
    service: 'msync',
    timestamp: new Date().toISOString(),
  }));

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? request.url;
    if (!pathname.startsWith('/api/')) return;
    if (PUBLIC_API_PATHS.has(pathname)) return;

    const token = getSessionToken(request);
    if (!isValidSession(db, token)) {
      return reply.code(401).send({ error: 'Authentication required' });
    }
  });

  registerAuthRoutes(app, db);
  registerDashboardRoutes(app, {
    db,
    pluginManager,
    accountStore,
    syncEngine,
    scheduler,
    eventBus,
  });
  registerPluginRoutes(app, { pluginManager, accountStore });
  registerAccountRoutes(app, { db, accountStore, pluginManager });
  registerSyncRoutes(app, { syncEngine, scheduler });
  registerSongRoutes(app, { db, syncEngine });
  registerSnapshotRoutes(app, { snapshotManager, syncEngine });
  registerNotificationRoutes(app, notifications, aiConfigStore);

  // Serve built React frontend in production when present
  if (options.serveStatic !== false) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const webDist = path.resolve(__dirname, '../../web/dist');
    if (fs.existsSync(webDist)) {
      await app.register(fastifyStatic, {
        root: webDist,
        prefix: '/',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      });
      app.setNotFoundHandler(async (request, reply) => {
        if (request.url.startsWith('/api/')) {
          return reply.code(404).send({ error: 'API route not found' });
        }
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        return reply.sendFile('index.html');
      });
    }
  }

  const close = async () => {
    scheduler.stop();
    await pluginManager.disposeAll();
    await app.close();
    db.close();
  };

  return {
    app,
    db,
    vault,
    eventBus,
    notifications,
    aiConfigStore,
    pluginManager,
    accountStore,
    snapshotManager,
    syncEngine,
    scheduler,
    close,
  };
}
