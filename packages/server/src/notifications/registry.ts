import type { NotificationEventType } from '@msync/shared';
import type { Vault } from '../crypto/vault.js';
import { nowIso, type AppDatabase } from '../db/database.js';
import { TelegramChannelDriver } from './telegram.js';
import type { NotificationChannelDriver, NotificationPayload } from './types.js';

export interface NotificationChannelView {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  events: NotificationEventType[];
  config: Record<string, unknown>;
  updatedAt: string;
}

const DEFAULT_EVENTS: NotificationEventType[] = [
  'sync_completed',
  'uncertain_matches',
  'sync_failed',
  'auth_expired',
  'rate_limited',
];

export class NotificationManager {
  private readonly drivers = new Map<string, NotificationChannelDriver>();

  constructor(
    private readonly db: AppDatabase,
    private readonly vault: Vault
  ) {
    this.registerDriver(new TelegramChannelDriver());
    this.ensureDefaultChannels();
  }

  registerDriver(driver: NotificationChannelDriver): void {
    this.drivers.set(driver.type, driver);
  }

  private ensureDefaultChannels(): void {
    const existing = this.db
      .prepare('SELECT id FROM notification_channels WHERE id = ?')
      .get('telegram') as { id: string } | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO notification_channels (id, type, name, enabled, config_encrypted, events_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'telegram',
          'telegram',
          'Telegram Bot',
          0,
          this.vault.encryptJson({ botToken: '', chatId: '' }),
          JSON.stringify(DEFAULT_EVENTS),
          nowIso()
        );
    }
  }

  listChannels(): NotificationChannelView[] {
    const rows = this.db
      .prepare('SELECT * FROM notification_channels ORDER BY name ASC')
      .all() as Record<string, unknown>[];

    return rows.map((row) => {
      const decrypted = this.vault.decryptJson<Record<string, unknown>>(
        String(row.config_encrypted),
        {}
      );
      const maskedConfig: Record<string, unknown> = { ...decrypted };
      if (typeof maskedConfig.botToken === 'string' && maskedConfig.botToken.length > 8) {
        maskedConfig.botTokenMasked =
          maskedConfig.botToken.slice(0, 6) + '...' + maskedConfig.botToken.slice(-4);
        maskedConfig.hasBotToken = true;
        delete maskedConfig.botToken;
      } else {
        maskedConfig.hasBotToken = Boolean(maskedConfig.botToken);
        maskedConfig.botTokenMasked = '';
        delete maskedConfig.botToken;
      }

      return {
        id: String(row.id),
        type: String(row.type),
        name: String(row.name),
        enabled: Number(row.enabled) === 1,
        events: JSON.parse(String(row.events_json)) as NotificationEventType[],
        config: maskedConfig,
        updatedAt: String(row.updated_at),
      };
    });
  }

  updateChannel(
    id: string,
    input: {
      enabled?: boolean;
      events?: NotificationEventType[];
      config?: Record<string, unknown>;
    }
  ): NotificationChannelView {
    const row = this.db
      .prepare('SELECT * FROM notification_channels WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`Notification channel not found: ${id}`);
    }

    const currentConfig = this.vault.decryptJson<Record<string, unknown>>(
      String(row.config_encrypted),
      {}
    );
    const mergedConfig = { ...currentConfig };
    if (input.config) {
      for (const [k, v] of Object.entries(input.config)) {
        if (v !== undefined && v !== null && v !== '') {
          mergedConfig[k] = v;
        } else if (k === 'chatId' && v === '') {
          mergedConfig[k] = '';
        }
      }
    }

    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(row.enabled);
    const events = input.events ?? (JSON.parse(String(row.events_json)) as NotificationEventType[]);
    const updatedAt = nowIso();

    this.db
      .prepare(
        `UPDATE notification_channels
         SET enabled = ?, config_encrypted = ?, events_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(enabled, this.vault.encryptJson(mergedConfig), JSON.stringify(events), updatedAt, id);

    return this.listChannels().find((c) => c.id === id)!;
  }

  async testChannel(id: string): Promise<void> {
    const row = this.db
      .prepare('SELECT * FROM notification_channels WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`Notification channel not found: ${id}`);
    }
    const driver = this.drivers.get(String(row.type));
    if (!driver) {
      throw new Error(`No notification driver for ${String(row.type)}`);
    }
    const config = this.vault.decryptJson<Record<string, unknown>>(
      String(row.config_encrypted),
      {}
    );
    await driver.test(config);
  }

  async dispatch(payload: NotificationPayload): Promise<void> {
    const rows = this.db
      .prepare('SELECT * FROM notification_channels WHERE enabled = 1')
      .all() as Record<string, unknown>[];

    for (const row of rows) {
      const events = JSON.parse(String(row.events_json)) as NotificationEventType[];
      if (!events.includes(payload.event)) continue;
      const driver = this.drivers.get(String(row.type));
      if (!driver) continue;
      const config = this.vault.decryptJson<Record<string, unknown>>(
        String(row.config_encrypted),
        {}
      );
      try {
        await driver.send(config, payload);
      } catch (err) {
        console.error(`[notifications] Failed sending to ${String(row.id)}:`, err);
      }
    }
  }
}
