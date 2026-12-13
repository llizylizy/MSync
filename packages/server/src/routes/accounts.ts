import type { FastifyInstance } from 'fastify';
import type { PlatformId, Playlist } from '@msync/shared';
import type { AccountStore } from '../accounts/store.js';
import { nowIso, type AppDatabase } from '../db/database.js';
import type { PluginManager } from '../plugins/manager.js';

const PLAYLIST_LIST_CACHE_TTL_MS = 10 * 60 * 1000;

export function registerAccountRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    accountStore: AccountStore;
    pluginManager: PluginManager;
  }
): void {
  app.get('/api/accounts', async () => {
    return { accounts: deps.accountStore.listAccounts() };
  });

  app.post<{
    Body: {
      pluginId?: PlatformId;
      label?: string;
      cookie?: string;
    };
  }>('/api/accounts', async (request, reply) => {
    const pluginId = request.body?.pluginId;
    const label = (request.body?.label ?? '').trim();
    const cookie = (request.body?.cookie ?? '').trim();
    if (!pluginId) {
      return reply.code(400).send({ error: 'pluginId is required' });
    }
    if (!cookie) {
      return reply.code(400).send({ error: 'cookie / MUSIC_U is required' });
    }

    try {
      const plugin = deps.pluginManager.getEnabledPlugin(pluginId);
      if (!plugin.validateCookie) {
        return reply.code(400).send({ error: `Plugin ${pluginId} does not support cookie login` });
      }
      const validated = await plugin.validateCookie(cookie);
      const account = deps.accountStore.upsertAccount({
        pluginId,
        label: label || validated.profile.displayName,
        externalUserId: validated.profile.externalUserId,
        displayName: validated.profile.displayName,
        avatarUrl: validated.profile.avatarUrl,
        authType: 'cookie',
        credentials: validated.credentials,
      });
      return { account };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put<{
    Params: { id: string };
    Body: { cookie?: string };
  }>('/api/accounts/:id/cookie', async (request, reply) => {
    const cookie = (request.body?.cookie ?? '').trim();
    if (!cookie) {
      return reply.code(400).send({ error: 'cookie is required' });
    }

    const existing = deps.accountStore.getAccount(request.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Account not found' });
    }

    try {
      const plugin = deps.pluginManager.getEnabledPlugin(existing.pluginId);
      if (!plugin.validateCookie) {
        return reply
          .code(400)
          .send({ error: `Plugin ${existing.pluginId} does not support cookie renewal` });
      }
      const validated = await plugin.validateCookie(cookie);
      if (String(validated.profile.externalUserId) !== String(existing.externalUserId)) {
        return reply.code(400).send({
          error: `Cookie belongs to a different account (${validated.profile.displayName} / ID ${validated.profile.externalUserId}), expected ID ${existing.externalUserId}`,
        });
      }

      const account = deps.accountStore.renewCredentials(existing.id, {
        displayName: validated.profile.displayName,
        avatarUrl: validated.profile.avatarUrl ?? null,
        authType: 'cookie',
        credentials: validated.credentials,
      });
      return { account };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/verify',
    async (request, reply) => {
      try {
        const { account, ctx } = deps.accountStore.getPluginAccountContext(request.params.id);
        const plugin = deps.pluginManager.getEnabledPlugin(account.pluginId);
        const profile = await plugin.verifyAccount(ctx);
        deps.accountStore.updateStatus(account.id, 'connected', {
          lastError: null,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl ?? null,
        });
        return { account: deps.accountStore.getAccount(account.id) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = (err as { statusCode?: number }).statusCode;
        if (!status) {
          deps.accountStore.updateStatus(request.params.id, 'expired', { lastError: msg });
        }
        return reply.code(status ?? 400).send({ error: msg });
      }
    }
  );

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    '/api/accounts/:id/playlists',
    async (request, reply) => {
      try {
        const { account, ctx } = deps.accountStore.getPluginAccountContext(request.params.id);
        const plugin = deps.pluginManager.getEnabledPlugin(account.pluginId);
        const forceRefresh =
          request.query?.refresh === '1' || request.query?.refresh === 'true';

        if (!forceRefresh) {
          const cached = deps.db
            .prepare(
              'SELECT playlists_json, expires_at FROM playlist_list_cache WHERE account_id = ?'
            )
            .get(account.id) as { playlists_json: string; expires_at: string } | undefined;
          if (cached && cached.expires_at > nowIso()) {
            return { playlists: JSON.parse(cached.playlists_json) as Playlist[] };
          }
        }

        const playlists = await plugin.listPlaylists(ctx);
        const now = nowIso();
        const expiresAt = new Date(Date.now() + PLAYLIST_LIST_CACHE_TTL_MS).toISOString();
        deps.db
          .prepare(
            `INSERT INTO playlist_list_cache (account_id, playlists_json, updated_at, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(account_id) DO UPDATE SET
               playlists_json = excluded.playlists_json,
               updated_at = excluded.updated_at,
               expires_at = excluded.expires_at`
          )
          .run(account.id, JSON.stringify(playlists), now, expiresAt);

        return { playlists };
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{
    Params: { id: string };
    Body: { name?: string; description?: string };
  }>('/api/accounts/:id/playlists', async (request, reply) => {
    const name = (request.body?.name ?? '').trim();
    if (!name) {
      return reply.code(400).send({ error: 'Playlist name is required' });
    }
    try {
      const { account, ctx } = deps.accountStore.getPluginAccountContext(request.params.id);
      const plugin = deps.pluginManager.getEnabledPlugin(account.pluginId);
      const playlist = await plugin.createPlaylist(ctx, name, request.body?.description);
      deps.db.prepare('DELETE FROM playlist_list_cache WHERE account_id = ?').run(account.id);
      return { playlist };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (request, reply) => {
    const deleted = deps.accountStore.deleteAccount(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Account not found' });
    }
    return { ok: true };
  });
}
