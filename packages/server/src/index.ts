import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

async function main() {
  const ctx = await buildApp({
    logger: process.env.NODE_ENV !== 'production',
  });

  const shutdown = async () => {
    console.log('[msync] Shutting down gracefully...');
    await ctx.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await ctx.app.listen({ port: PORT, host: HOST });
  console.log(`[msync] Server listening on http://${HOST}:${PORT}`);
}

main().catch((err) => {
  console.error('[msync] Fatal startup error:', err);
  process.exit(1);
});
