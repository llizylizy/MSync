import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PlatformId, RateLimitConfig } from '@msync/shared';
import type { AccountStore } from '../accounts/store.js';
import type { PluginManager } from '../plugins/manager.js';

interface OAuthStateEntry {
  label: string;
  redirectUri: string;
  expiresAt: number;
}

interface OAuthResultEntry {
  status: 'pending' | 'success' | 'error';
  displayName?: string;
  message?: string;
  expiresAt: number;
}

const OAUTH_TTL_MS = 10 * 60 * 1000;

function normalizeSpotifyOrigin(rawOrigin: string): string | null {
  try {
    const url = new URL(rawOrigin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    if (url.protocol === 'http:' && url.hostname === 'localhost') {
      url.hostname = '127.0.0.1';
    }
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderOAuthCallbackHtml(payload: {
  status: 'success' | 'error';
  displayName?: string;
  message?: string;
}): string {
  const isSuccess = payload.status === 'success';
  const title = isSuccess ? 'Spotify Account Connected' : 'Spotify Authorization Failed';
  const detail = isSuccess
    ? `Connected${payload.displayName ? ` as ${payload.displayName}` : ''}. You can close this tab and return to MSync.`
    : payload.message || 'Spotify OAuth failed.';
  const fallbackHref = isSuccess
    ? '/accounts?oauth=success'
    : `/accounts?oauth=error&message=${encodeURIComponent(detail)}`;
  const scriptPayload = JSON.stringify({
    type: 'msync:spotify-oauth',
    status: payload.status,
    displayName: payload.displayName,
    message: payload.message,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
    .card { max-width: 440px; width: 100%; border-radius: 16px; border: 1px solid ${isSuccess ? '#10b9814d' : '#f43f5e4d'}; background: #18181b; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    h1 { margin: 0 0 8px; font-size: 18px; color: ${isSuccess ? '#34d399' : '#fb7185'}; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #d4d4d8; word-break: break-word; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    button, a { display: inline-flex; align-items: center; justify-content: center; border-radius: 8px; padding: 9px 14px; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; }
    button { background: #10b981; color: #09090b; }
    a { background: #27272a; color: #e4e4e7; border: 1px solid #3f3f46; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    <div class="actions">
      <button type="button" onclick="window.close()">Close Tab</button>
      <a href="${escapeHtml(fallbackHref)}">Open MSync Accounts</a>
    </div>
  </div>
  <script>
    (function () {
      var data = ${scriptPayload};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(data, '*');
        }
      } catch (_) {}
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          var ch = new BroadcastChannel('msync-spotify-oauth');
          ch.postMessage(data);
          ch.close();
        }
      } catch (_) {}
      if (data.status === 'success') {
        setTimeout(function () { window.close(); }, 1200);
      }
    })();
  </script>
</body>
</html>`;
}

export function registerPluginRoutes(
  app: FastifyInstance,
  deps: {
    pluginManager: PluginManager;
    accountStore: AccountStore;
  }
): void {
  const oauthStates = new Map<string, OAuthStateEntry>();
  const oauthResults = new Map<string, OAuthResultEntry>();

  const pruneOAuthMaps = () => {
    const now = Date.now();
    for (const [key, entry] of oauthStates.entries()) {
      if (entry.expiresAt < now) oauthStates.delete(key);
    }
    for (const [key, entry] of oauthResults.entries()) {
      if (entry.expiresAt < now) oauthResults.delete(key);
    }
  };

  app.get('/api/plugins', async () => {
    return { plugins: deps.pluginManager.listPlugins() };
  });

  app.post<{ Params: { id: PlatformId } }>(
    '/api/plugins/:id/enable',
    async (request, reply) => {
      try {
        const plugin = await deps.pluginManager.enablePlugin(request.params.id);
        return { plugin };
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{ Params: { id: PlatformId } }>(
    '/api/plugins/:id/disable',
    async (request, reply) => {
      try {
        const plugin = await deps.pluginManager.disablePlugin(request.params.id);
        return { plugin };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.put<{
    Params: { id: PlatformId };
    Body: { config?: Record<string, unknown>; rateLimit?: Partial<RateLimitConfig> };
  }>('/api/plugins/:id/settings', async (request, reply) => {
    try {
      const plugin = await deps.pluginManager.updateSettings(request.params.id, {
        config: request.body?.config,
        rateLimit: request.body?.rateLimit,
      });
      return { plugin };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: PlatformId } }>(
    '/api/plugins/:id/clear-cooldown',
    async (request, reply) => {
      try {
        const plugin = deps.pluginManager.clearCooldown(request.params.id);
        return { plugin };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Spotify OAuth start (requires admin auth)
  app.get<{ Querystring: { label?: string; origin?: string } }>(
    '/api/plugins/spotify/oauth/start',
    async (request, reply) => {
      try {
        pruneOAuthMaps();
        const spotify = deps.pluginManager.getEnabledPlugin('spotify');
        if (!spotify.getOAuthUrl) {
          return reply.code(400).send({ error: 'Spotify plugin does not support OAuth' });
        }

        const state = crypto.randomBytes(16).toString('hex');
        const proto =
          (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ||
          request.protocol ||
          'http';
        const host =
          (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ||
          request.headers.host ||
          '127.0.0.1:3000';
        const fallbackOrigin =
          (request.query.origin ? normalizeSpotifyOrigin(request.query.origin) : null) ??
          normalizeSpotifyOrigin(`${proto}://${host}`) ??
          'http://127.0.0.1:3000';
        const defaultRedirectUri = `${fallbackOrigin}/api/plugins/spotify/oauth/callback`;
        const label = (request.query.label ?? 'Spotify Account').trim() || 'Spotify Account';
        const expiresAt = Date.now() + OAUTH_TTL_MS;

        oauthStates.set(state, {
          label,
          redirectUri: defaultRedirectUri,
          expiresAt,
        });
        oauthResults.set(state, {
          status: 'pending',
          expiresAt,
        });

        const url = spotify.getOAuthUrl(state, defaultRedirectUri);
        const effectiveRedirectUri =
          new URL(url).searchParams.get('redirect_uri') ?? defaultRedirectUri;
        return { url, redirectUri: effectiveRedirectUri, state };
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Spotify OAuth status polling (requires admin auth)
  app.get<{ Querystring: { state?: string } }>(
    '/api/plugins/spotify/oauth/status',
    async (request) => {
      const state = request.query.state?.trim();
      if (!state) {
        return { status: 'expired' as const, message: 'Spotify OAuth session expired' };
      }
      const entry = oauthResults.get(state);
      if (!entry || entry.expiresAt < Date.now()) {
        oauthResults.delete(state);
        return { status: 'expired' as const, message: 'Spotify OAuth session expired' };
      }
      return {
        status: entry.status,
        displayName: entry.displayName,
        message: entry.message,
      };
    }
  );

  // Spotify OAuth callback (public redirect target from Spotify)
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/api/plugins/spotify/oauth/callback',
    async (request, reply) => {
      const { code, state, error } = request.query;

      const sendCallbackHtml = (payload: {
        status: 'success' | 'error';
        displayName?: string;
        message?: string;
      }) => {
        if (state) {
          oauthResults.set(state, {
            status: payload.status,
            displayName: payload.displayName,
            message: payload.message,
            expiresAt: Date.now() + OAUTH_TTL_MS,
          });
        }
        return reply.type('text/html; charset=utf-8').send(renderOAuthCallbackHtml(payload));
      };

      if (error) {
        if (state) oauthStates.delete(state);
        return sendCallbackHtml({ status: 'error', message: error });
      }
      if (!code || !state) {
        return sendCallbackHtml({ status: 'error', message: 'Missing code or state' });
      }

      const entry = oauthStates.get(state);
      oauthStates.delete(state);
      if (!entry || entry.expiresAt < Date.now()) {
        return sendCallbackHtml({ status: 'error', message: 'OAuth state expired' });
      }

      try {
        const spotify = deps.pluginManager.getEnabledPlugin('spotify');
        if (!spotify.exchangeOAuthCode) {
          throw new Error('Spotify OAuth handler missing');
        }
        const res = await spotify.exchangeOAuthCode(code, entry.redirectUri);
        deps.accountStore.upsertAccount({
          pluginId: 'spotify',
          label: entry.label,
          externalUserId: res.profile.externalUserId,
          displayName: res.profile.displayName,
          avatarUrl: res.profile.avatarUrl,
          authType: 'oauth',
          credentials: res.credentials,
        });
        return sendCallbackHtml({ status: 'success', displayName: res.profile.displayName });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return sendCallbackHtml({ status: 'error', message: msg });
      }
    }
  );

  // Netease QR login start
  app.post('/api/plugins/netease/qr/start', async (_request, reply) => {
    try {
      const netease = deps.pluginManager.getEnabledPlugin('netease');
      if (!netease.startQrLogin) {
        return reply.code(400).send({ error: 'Netease QR login unavailable' });
      }
      return await netease.startQrLogin();
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Netease QR login poll (auto-saves account when status === 'authorized')
  app.get<{ Querystring: { key?: string; label?: string; accountId?: string } }>(
    '/api/plugins/netease/qr/poll',
    async (request, reply) => {
      try {
        const key = request.query.key?.trim();
        if (!key) {
          return reply.code(400).send({ error: 'Missing QR key' });
        }
        const netease = deps.pluginManager.getEnabledPlugin('netease');
        if (!netease.pollQrLogin) {
          return reply.code(400).send({ error: 'Netease QR login unavailable' });
        }
        const result = await netease.pollQrLogin(key);
        if (result.status === 'authorized' && result.profile && result.credentials) {
          const targetAccountId = request.query.accountId?.trim();
          if (targetAccountId) {
            const existing = deps.accountStore.getAccount(targetAccountId);
            if (!existing || existing.pluginId !== 'netease') {
              return reply.code(404).send({ error: 'Account not found' });
            }
            if (String(result.profile.externalUserId) !== String(existing.externalUserId)) {
              return reply.code(400).send({
                error: `QR login belongs to a different account (${result.profile.displayName} / ID ${result.profile.externalUserId}), expected ID ${existing.externalUserId}`,
              });
            }
            const account = deps.accountStore.renewCredentials(existing.id, {
              displayName: result.profile.displayName,
              avatarUrl: result.profile.avatarUrl ?? null,
              authType: 'qr',
              credentials: result.credentials,
            });
            return { ...result, account };
          }
          const label = (request.query.label ?? result.profile.displayName).trim() || 'Netease Account';
          const account = deps.accountStore.upsertAccount({
            pluginId: 'netease',
            label,
            externalUserId: result.profile.externalUserId,
            displayName: result.profile.displayName,
            avatarUrl: result.profile.avatarUrl,
            authType: 'qr',
            credentials: result.credentials,
          });
          return { ...result, account };
        }
        return result;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // QQ Music QR login start
  app.post('/api/plugins/qq-music/qr/start', async (_request, reply) => {
    try {
      const qq = deps.pluginManager.getEnabledPlugin('qq-music');
      if (!qq.startQrLogin) {
        return reply.code(400).send({ error: 'QQ Music QR login unavailable' });
      }
      return await qq.startQrLogin();
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // QQ Music QR login poll (auto-saves account when status === 'authorized')
  app.get<{ Querystring: { key?: string; label?: string; accountId?: string } }>(
    '/api/plugins/qq-music/qr/poll',
    async (request, reply) => {
      try {
        const key = request.query.key?.trim();
        if (!key) {
          return reply.code(400).send({ error: 'Missing QR key' });
        }
        const qq = deps.pluginManager.getEnabledPlugin('qq-music');
        if (!qq.pollQrLogin) {
          return reply.code(400).send({ error: 'QQ Music QR login unavailable' });
        }
        const result = await qq.pollQrLogin(key);
        if (result.status === 'authorized' && result.profile && result.credentials) {
          const targetAccountId = request.query.accountId?.trim();
          if (targetAccountId) {
            const existing = deps.accountStore.getAccount(targetAccountId);
            if (!existing || existing.pluginId !== 'qq-music') {
              return reply.code(404).send({ error: 'Account not found' });
            }
            if (String(result.profile.externalUserId) !== String(existing.externalUserId)) {
              return reply.code(400).send({
                error: `QR login belongs to a different account (${result.profile.displayName} / ID ${result.profile.externalUserId}), expected ID ${existing.externalUserId}`,
              });
            }
            const account = deps.accountStore.renewCredentials(existing.id, {
              displayName: result.profile.displayName,
              avatarUrl: result.profile.avatarUrl ?? null,
              authType: 'qr',
              credentials: result.credentials,
            });
            return { ...result, account };
          }
          const label =
            (request.query.label ?? result.profile.displayName).trim() || 'QQ Music Account';
          const account = deps.accountStore.upsertAccount({
            pluginId: 'qq-music',
            label,
            externalUserId: result.profile.externalUserId,
            displayName: result.profile.displayName,
            avatarUrl: result.profile.avatarUrl,
            authType: 'qr',
            credentials: result.credentials,
          });
          return { ...result, account };
        }
        return result;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );
}
