import crypto from 'node:crypto';
import type {
  AccountStatus,
  AuthType,
  PlatformId,
  PluginAccountContext,
} from '@msync/shared';
import type { Vault } from '../crypto/vault.js';
import { nowIso, type AppDatabase } from '../db/database.js';

export interface AccountRecord {
  id: string;
  pluginId: PlatformId;
  label: string;
  externalUserId: string;
  displayName: string;
  avatarUrl: string | null;
  authType: AuthType;
  status: AccountStatus;
  lastError: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class AccountStore {
  constructor(
    private readonly db: AppDatabase,
    private readonly vault: Vault
  ) {}

  listAccounts(): AccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM platform_accounts ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  getAccount(id: string): AccountRecord | null {
    const row = this.db
      .prepare('SELECT * FROM platform_accounts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  upsertAccount(input: {
    pluginId: PlatformId;
    label: string;
    externalUserId: string;
    displayName: string;
    avatarUrl?: string;
    authType: AuthType;
    credentials: Record<string, unknown>;
  }): AccountRecord {
    const now = nowIso();
    const existing = this.db
      .prepare('SELECT id FROM platform_accounts WHERE plugin_id = ? AND external_user_id = ?')
      .get(input.pluginId, input.externalUserId) as { id: string } | undefined;

    const id = existing?.id ?? crypto.randomUUID();
    const encrypted = this.vault.encryptJson(input.credentials);

    if (existing) {
      this.db
        .prepare(
          `UPDATE platform_accounts
           SET label = ?, display_name = ?, avatar_url = ?, auth_type = ?,
               credentials_encrypted = ?, status = 'connected', last_error = NULL,
               last_verified_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.label,
          input.displayName,
          input.avatarUrl ?? null,
          input.authType,
          encrypted,
          now,
          now,
          id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO platform_accounts (
            id, plugin_id, label, external_user_id, display_name, avatar_url,
            auth_type, credentials_encrypted, status, last_error, last_verified_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'connected', NULL, ?, ?, ?)`
        )
        .run(
          id,
          input.pluginId,
          input.label,
          input.externalUserId,
          input.displayName,
          input.avatarUrl ?? null,
          input.authType,
          encrypted,
          now,
          now,
          now
        );
    }

    return this.getAccount(id)!;
  }

  renewCredentials(
    id: string,
    input: {
      displayName?: string;
      avatarUrl?: string | null;
      authType?: AuthType;
      credentials: Record<string, unknown>;
    }
  ): AccountRecord {
    const existing = this.getAccount(id);
    if (!existing) {
      throw new Error(`Account not found: ${id}`);
    }
    const now = nowIso();
    const encrypted = this.vault.encryptJson(input.credentials);

    this.db
      .prepare(
        `UPDATE platform_accounts
         SET credentials_encrypted = ?,
             display_name = COALESCE(?, display_name),
             avatar_url = COALESCE(?, avatar_url),
             auth_type = COALESCE(?, auth_type),
             status = 'connected',
             last_error = NULL,
             last_verified_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        encrypted,
        input.displayName ?? null,
        input.avatarUrl ?? null,
        input.authType ?? null,
        now,
        now,
        id
      );

    this.db.prepare('DELETE FROM playlist_list_cache WHERE account_id = ?').run(id);
    return this.getAccount(id)!;
  }

  updateStatus(
    id: string,
    status: AccountStatus,
    opts?: { lastError?: string | null; displayName?: string; avatarUrl?: string | null }
  ): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE platform_accounts
         SET status = ?,
             last_error = ?,
             display_name = COALESCE(?, display_name),
             avatar_url = COALESCE(?, avatar_url),
             last_verified_at = CASE WHEN ? = 'connected' THEN ? ELSE last_verified_at END,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        opts?.lastError ?? null,
        opts?.displayName ?? null,
        opts?.avatarUrl ?? null,
        status,
        now,
        now,
        id
      );
  }

  deleteAccount(id: string): boolean {
    this.db.prepare('DELETE FROM playlist_list_cache WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM playlist_tracks_cache WHERE account_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM platform_accounts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  getPluginAccountContext(id: string): { account: AccountRecord; ctx: PluginAccountContext } {
    const row = this.db
      .prepare('SELECT * FROM platform_accounts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`Account not found: ${id}`);
    }
    const account = this.mapRow(row);
    const credentials = this.vault.decryptJson<Record<string, unknown>>(
      String(row.credentials_encrypted),
      {}
    );

    const ctx: PluginAccountContext = {
      accountId: account.id,
      externalUserId: account.externalUserId,
      credentials,
      onCredentialsUpdated: async (updatedCreds) => {
        this.db
          .prepare('UPDATE platform_accounts SET credentials_encrypted = ?, updated_at = ? WHERE id = ?')
          .run(this.vault.encryptJson(updatedCreds), nowIso(), account.id);
      },
    };

    return { account, ctx };
  }

  private mapRow(row: Record<string, unknown>): AccountRecord {
    return {
      id: String(row.id),
      pluginId: row.plugin_id as PlatformId,
      label: String(row.label),
      externalUserId: String(row.external_user_id),
      displayName: String(row.display_name),
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
      authType: row.auth_type as AuthType,
      status: row.status as AccountStatus,
      lastError: row.last_error ? String(row.last_error) : null,
      lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
