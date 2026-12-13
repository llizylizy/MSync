import type {
  MusicPlatformPlugin,
  PlatformId,
  PluginManifest,
  RateLimitConfig,
  RateLimiterStats,
} from '@msync/shared';
import type { Vault } from '../crypto/vault.js';
import { nowIso, type AppDatabase } from '../db/database.js';
import type { EventBus } from '../events/bus.js';
import type { NotificationManager } from '../notifications/registry.js';
import { RateLimiter } from '../rate-limit/limiter.js';

export class PluginDisabledError extends Error {
  readonly statusCode = 403;
  constructor(pluginId: string) {
    super(`Plugin "${pluginId}" is disabled. Enable it in the Plugins panel first.`);
    this.name = 'PluginDisabledError';
  }
}

export class PluginNotReadyError extends Error {
  readonly statusCode = 400;
  constructor(pluginId: string) {
    super(`Plugin "${pluginId}" is not yet available in this release.`);
    this.name = 'PluginNotReadyError';
  }
}

export interface PluginStateView {
  id: PlatformId;
  manifest: PluginManifest;
  enabled: boolean;
  rateLimit: RateLimitConfig;
  rateLimiterStats: RateLimiterStats | null;
  config: Record<string, unknown>;
  updatedAt: string;
}

function normalizeRateLimit(
  raw: Partial<RateLimitConfig> | null | undefined,
  fallback: RateLimitConfig
): RateLimitConfig {
  return {
    requestsPerMinute: Math.min(Math.max(Number(raw?.requestsPerMinute ?? fallback.requestsPerMinute), 1), 300),
    maxConcurrency: Math.min(Math.max(Number(raw?.maxConcurrency ?? fallback.maxConcurrency), 1), 10),
    minDelayMs: Math.min(Math.max(Number(raw?.minDelayMs ?? fallback.minDelayMs), 0), 30000),
    jitterMs: Math.min(Math.max(Number(raw?.jitterMs ?? fallback.jitterMs), 0), 15000),
    maxSearchesPerRun: Math.min(
      Math.max(Math.round(Number(raw?.maxSearchesPerRun ?? fallback.maxSearchesPerRun ?? 0)), 0),
      5000
    ),
  };
}

export class PluginManager {
  private readonly registry = new Map<PlatformId, MusicPlatformPlugin>();
  private readonly limiters = new Map<PlatformId, RateLimiter>();
  private readonly enabledIds = new Set<PlatformId>();

  constructor(
    private readonly db: AppDatabase,
    private readonly vault: Vault,
    private readonly eventBus: EventBus,
    private readonly notifications: NotificationManager
  ) {}

  register(plugin: MusicPlatformPlugin): void {
    const id = plugin.manifest.id;
    this.registry.set(id, plugin);

    const existing = this.db
      .prepare('SELECT id, rate_limit_json FROM plugins WHERE id = ?')
      .get(id) as { id: string; rate_limit_json: string } | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO plugins (id, enabled, config_encrypted, rate_limit_json, updated_at)
           VALUES (?, 0, ?, ?, ?)`
        )
        .run(
          id,
          this.vault.encryptJson({}),
          JSON.stringify(plugin.manifest.defaultRateLimit),
          nowIso()
        );
      return;
    }

    if (id === 'spotify') {
      try {
        const parsed = JSON.parse(existing.rate_limit_json) as Partial<RateLimitConfig>;
        if (
          parsed.maxSearchesPerRun === undefined &&
          parsed.requestsPerMinute === 30 &&
          parsed.maxConcurrency === 2 &&
          parsed.minDelayMs === 350 &&
          parsed.jitterMs === 200
        ) {
          this.db
            .prepare('UPDATE plugins SET rate_limit_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(plugin.manifest.defaultRateLimit), nowIso(), id);
        }
      } catch {
        // Ignore malformed legacy JSON; fallback handles it
      }
    }
  }

  async initEnabledFromDb(): Promise<void> {
    const rows = this.db
      .prepare('SELECT id, enabled FROM plugins')
      .all() as Array<{ id: string; enabled: number }>;

    for (const row of rows) {
      if (row.enabled === 1) {
        const plugin = this.registry.get(row.id as PlatformId);
        if (plugin && plugin.manifest.ready) {
          await this.activatePlugin(plugin.manifest.id);
        }
      }
    }
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.enabledIds]) {
      await this.deactivatePlugin(id);
    }
  }

  private getRow(id: PlatformId): {
    id: string;
    enabled: number;
    config_encrypted: string | null;
    rate_limit_json: string;
    updated_at: string;
  } {
    const row = this.db
      .prepare('SELECT * FROM plugins WHERE id = ?')
      .get(id) as
      | {
          id: string;
          enabled: number;
          config_encrypted: string | null;
          rate_limit_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      throw new Error(`Unknown plugin: ${id}`);
    }
    return row;
  }

  private loadPausedUntilMs(id: PlatformId): number {
    const row = this.db
      .prepare('SELECT value_encrypted FROM app_settings WHERE key = ?')
      .get(`rate_limit_pause:${id}`) as { value_encrypted: string } | undefined;
    if (!row) return 0;
    const data = this.vault.decryptJson<{ pausedUntilMs?: number }>(row.value_encrypted, {});
    const until = Number(data.pausedUntilMs ?? 0);
    if (!Number.isFinite(until) || until <= Date.now()) {
      this.clearPausedUntil(id);
      return 0;
    }
    return until;
  }

  private savePausedUntilMs(id: PlatformId, pausedUntilMs: number): void {
    if (!Number.isFinite(pausedUntilMs) || pausedUntilMs <= Date.now()) {
      this.clearPausedUntil(id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_encrypted, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_encrypted = excluded.value_encrypted,
           updated_at = excluded.updated_at`
      )
      .run(`rate_limit_pause:${id}`, this.vault.encryptJson({ pausedUntilMs }), nowIso());
  }

  private clearPausedUntil(id: PlatformId): void {
    this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(`rate_limit_pause:${id}`);
  }

  private async activatePlugin(id: PlatformId): Promise<void> {
    const plugin = this.registry.get(id);
    if (!plugin) throw new Error(`Unknown plugin: ${id}`);
    if (!plugin.manifest.ready) throw new PluginNotReadyError(id);

    const row = this.getRow(id);
    const config = this.vault.decryptJson<Record<string, unknown>>(row.config_encrypted, {});
    const rateLimit = normalizeRateLimit(
      JSON.parse(row.rate_limit_json) as Partial<RateLimitConfig>,
      plugin.manifest.defaultRateLimit
    );
    const initialPausedUntilMs = this.loadPausedUntilMs(id);

    this.limiters.get(id)?.dispose();
    const limiter = new RateLimiter(
      id,
      rateLimit,
      (retryAfterMs, reason) => {
        const untilMs = Date.now() + retryAfterMs;
        if (retryAfterMs >= 10_000) {
          this.savePausedUntilMs(id, untilMs);
        }
        const resumeAt = new Date(untilMs).toISOString();
        this.eventBus.emit('rate_limited', { pluginId: id, retryAfterMs, resumeAt, reason });
        void this.notifications.dispatch({
          event: 'rate_limited',
          title: `${plugin.manifest.name} Rate Limited`,
          summary: `Paused requests for ${Math.ceil(retryAfterMs / 1000)}s until ${resumeAt} (${reason ?? 'API limit'})`,
          details: {
            Platform: plugin.manifest.name,
            Cooldown: `${Math.ceil(retryAfterMs / 1000)}s`,
            ResumesAt: resumeAt,
          },
          timestamp: nowIso(),
        });
      },
      initialPausedUntilMs
    );

    await plugin.init({
      config,
      fetchWithLimit: (accountId, fn) => limiter.execute(accountId, fn),
      reportRateLimit: (retryAfterMs, reason) => limiter.reportRateLimit(retryAfterMs, reason),
      logger: {
        info: (msg, meta) => console.log(`[plugin:${id}] ${msg}`, meta ?? ''),
        warn: (msg, meta) => console.warn(`[plugin:${id}] ${msg}`, meta ?? ''),
        error: (msg, meta) => console.error(`[plugin:${id}] ${msg}`, meta ?? ''),
      },
    });

    this.limiters.set(id, limiter);
    this.enabledIds.add(id);
  }

  private async deactivatePlugin(id: PlatformId): Promise<void> {
    const plugin = this.registry.get(id);
    if (plugin && this.enabledIds.has(id)) {
      await plugin.dispose();
    }
    this.limiters.get(id)?.dispose();
    this.limiters.delete(id);
    this.enabledIds.delete(id);
  }

  async enablePlugin(id: PlatformId): Promise<PluginStateView> {
    const plugin = this.registry.get(id);
    if (!plugin) throw new Error(`Unknown plugin: ${id}`);
    if (!plugin.manifest.ready) throw new PluginNotReadyError(id);

    await this.activatePlugin(id);
    this.db
      .prepare('UPDATE plugins SET enabled = 1, updated_at = ? WHERE id = ?')
      .run(nowIso(), id);

    this.eventBus.emit('plugin_toggled', { pluginId: id, enabled: true });
    return this.getPluginView(id);
  }

  async disablePlugin(id: PlatformId): Promise<PluginStateView> {
    if (!this.registry.has(id)) throw new Error(`Unknown plugin: ${id}`);

    await this.deactivatePlugin(id);
    this.db
      .prepare('UPDATE plugins SET enabled = 0, updated_at = ? WHERE id = ?')
      .run(nowIso(), id);

    this.eventBus.emit('plugin_toggled', { pluginId: id, enabled: false });
    return this.getPluginView(id);
  }

  async updateSettings(
    id: PlatformId,
    input: {
      config?: Record<string, unknown>;
      rateLimit?: Partial<RateLimitConfig>;
    }
  ): Promise<PluginStateView> {
    const plugin = this.registry.get(id);
    if (!plugin) throw new Error(`Unknown plugin: ${id}`);

    const row = this.getRow(id);
    const currentConfig = this.vault.decryptJson<Record<string, unknown>>(row.config_encrypted, {});
    const mergedConfig = { ...currentConfig };

    if (input.config) {
      const secretKeys = new Set(
        plugin.manifest.configSchema.filter((f) => f.secret).map((f) => f.key)
      );
      for (const [k, v] of Object.entries(input.config)) {
        if (secretKeys.has(k) && (v === '' || v === undefined || v === null)) {
          // Keep existing secret when omitted or empty in UI form
          continue;
        }
        mergedConfig[k] = v;
      }
    }

    const currentRate = normalizeRateLimit(
      JSON.parse(row.rate_limit_json) as Partial<RateLimitConfig>,
      plugin.manifest.defaultRateLimit
    );
    const mergedRate = normalizeRateLimit(input.rateLimit, currentRate);

    if (
      (id === 'spotify' &&
        String(mergedConfig.clientId ?? '').trim() !== String(currentConfig.clientId ?? '').trim()) ||
      (id === 'netease' &&
        String(mergedConfig.externalApiUrl ?? '').trim() !==
          String(currentConfig.externalApiUrl ?? '').trim())
    ) {
      this.clearPausedUntil(id);
    }

    this.db
      .prepare(
        `UPDATE plugins SET config_encrypted = ?, rate_limit_json = ?, updated_at = ? WHERE id = ?`
      )
      .run(this.vault.encryptJson(mergedConfig), JSON.stringify(mergedRate), nowIso(), id);

    if (this.enabledIds.has(id)) {
      await this.activatePlugin(id);
    }

    return this.getPluginView(id);
  }

  clearCooldown(id: PlatformId): PluginStateView {
    if (!this.registry.has(id)) throw new Error(`Unknown plugin: ${id}`);
    this.clearPausedUntil(id);
    this.limiters.get(id)?.clearPause();
    return this.getPluginView(id);
  }

  isEnabled(id: PlatformId): boolean {
    return this.enabledIds.has(id);
  }

  getEnabledPlugin(id: PlatformId): MusicPlatformPlugin {
    const plugin = this.registry.get(id);
    if (!plugin) throw new Error(`Unknown plugin: ${id}`);
    if (!plugin.manifest.ready) throw new PluginNotReadyError(id);
    if (!this.enabledIds.has(id)) throw new PluginDisabledError(id);
    return plugin;
  }

  getRateLimitConfig(id: PlatformId): RateLimitConfig | null {
    const active = this.limiters.get(id);
    if (active) return active.getConfig();
    const plugin = this.registry.get(id);
    if (!plugin) return null;
    const row = this.db
      .prepare('SELECT rate_limit_json FROM plugins WHERE id = ?')
      .get(id) as { rate_limit_json: string } | undefined;
    if (!row) return plugin.manifest.defaultRateLimit;
    return normalizeRateLimit(
      JSON.parse(row.rate_limit_json) as Partial<RateLimitConfig>,
      plugin.manifest.defaultRateLimit
    );
  }

  getPausedUntilMs(id: PlatformId): number {
    const active = this.limiters.get(id);
    if (active) return active.getPausedUntilMs();
    return this.loadPausedUntilMs(id);
  }

  getRateLimiterStats(): RateLimiterStats[] {
    const stats: RateLimiterStats[] = [];
    for (const limiter of this.limiters.values()) {
      stats.push(limiter.getStats());
    }
    return stats;
  }

  getPluginView(id: PlatformId): PluginStateView {
    const plugin = this.registry.get(id);
    if (!plugin) throw new Error(`Unknown plugin: ${id}`);
    const row = this.getRow(id);
    const rawConfig = this.vault.decryptJson<Record<string, unknown>>(row.config_encrypted, {});
    const maskedConfig: Record<string, unknown> = {};

    for (const field of plugin.manifest.configSchema) {
      const val = rawConfig[field.key];
      if (field.secret) {
        maskedConfig[`${field.key}Configured`] = typeof val === 'string' && val.length > 0;
        maskedConfig[field.key] = '';
      } else {
        maskedConfig[field.key] = val ?? '';
      }
    }

    return {
      id,
      manifest: plugin.manifest,
      enabled: row.enabled === 1 && this.enabledIds.has(id),
      rateLimit: normalizeRateLimit(
        JSON.parse(row.rate_limit_json) as Partial<RateLimitConfig>,
        plugin.manifest.defaultRateLimit
      ),
      rateLimiterStats: this.limiters.get(id)?.getStats() ?? null,
      config: maskedConfig,
      updatedAt: row.updated_at,
    };
  }

  listPlugins(): PluginStateView[] {
    return Array.from(this.registry.keys()).map((id) => this.getPluginView(id));
  }
}
