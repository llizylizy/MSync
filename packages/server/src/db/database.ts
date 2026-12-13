import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './schema.js';

export type AppDatabase = DatabaseSync;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  ensureColumns(db, 'sync_rules', [
    ['sync_existing', 'INTEGER NOT NULL DEFAULT 1'],
    ['baseline_track_ids_json', 'TEXT'],
    ['notify_events_json', `TEXT NOT NULL DEFAULT '["sync_completed","uncertain_matches","sync_failed"]'`],
    ['match_attributes_json', `TEXT NOT NULL DEFAULT '["title","artist","album"]'`],
    ['ai_match_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ]);
  ensureColumns(db, 'song_sync_items', [['ai_suggestion_json', 'TEXT']]);
  ensureColumns(db, 'track_mappings', [
    ['match_reason', 'TEXT'],
    ['candidates_json', 'TEXT'],
    ['ai_suggestion_json', 'TEXT'],
    ['ai_candidates_hash', 'TEXT'],
    ['expires_at', 'TEXT'],
  ]);
  return db;
}

function ensureColumns(
  db: DatabaseSync,
  table: string,
  columns: Array<[name: string, definition: string]>
): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  for (const [name, def] of columns) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def};`);
    }
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
