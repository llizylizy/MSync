import type { FastifyInstance } from 'fastify';
import type { NotificationEventType } from '@msync/shared';
import type { AiConfigStore } from '../matching/ai-matcher.js';
import type { NotificationManager } from '../notifications/registry.js';

export function registerNotificationRoutes(
  app: FastifyInstance,
  notifications: NotificationManager,
  aiConfigStore?: AiConfigStore
): void {
  app.get('/api/notifications', async () => {
    return { channels: notifications.listChannels() };
  });

  app.put<{
    Params: { id: string };
    Body: {
      enabled?: boolean;
      events?: NotificationEventType[];
      config?: Record<string, unknown>;
    };
  }>('/api/notifications/:id', async (request, reply) => {
    try {
      const channel = notifications.updateChannel(request.params.id, request.body ?? {});
      return { channel };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/notifications/:id/test',
    async (request, reply) => {
      try {
        await notifications.testChannel(request.params.id);
        return { ok: true };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  if (aiConfigStore) {
    app.get('/api/settings/ai', async () => {
      return { ai: aiConfigStore.getMaskedConfig() };
    });

    app.put<{
      Body: { baseUrl?: string; apiKey?: string; model?: string };
    }>('/api/settings/ai', async (request, reply) => {
      try {
        const ai = aiConfigStore.saveConfig(request.body ?? {});
        return { ai };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/settings/ai/test', async (_request, reply) => {
      try {
        await aiConfigStore.testConfig();
        return { ok: true };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  }
}
