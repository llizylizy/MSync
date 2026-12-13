export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS admin_user (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  config_encrypted TEXT,
  rate_limit_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_accounts (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  label TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  auth_type TEXT NOT NULL,
  credentials_encrypted TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'connected',
  last_error TEXT,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source_account_id TEXT NOT NULL,
  source_target_type TEXT NOT NULL,
  source_target_id TEXT NOT NULL,
  source_target_name TEXT NOT NULL,
  dest_account_id TEXT NOT NULL,
  dest_target_type TEXT NOT NULL,
  dest_target_id TEXT NOT NULL,
  dest_target_name TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'one_way',
  schedule_mode TEXT NOT NULL DEFAULT 'manual',
  cron_expression TEXT,
  auto_poll_minutes INTEGER NOT NULL DEFAULT 15,
  allow_deletions INTEGER NOT NULL DEFAULT 0,
  max_delete_ratio REAL NOT NULL DEFAULT 0.2,
  sync_existing INTEGER NOT NULL DEFAULT 1,
  baseline_track_ids_json TEXT,
  notify_events_json TEXT NOT NULL DEFAULT '["sync_completed","uncertain_matches","sync_failed"]',
  match_attributes_json TEXT NOT NULL DEFAULT '["title","artist","album"]',
  ai_match_enabled INTEGER NOT NULL DEFAULT 0,
  last_source_fingerprint TEXT,
  last_dest_fingerprint TEXT,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total_scanned INTEGER DEFAULT 0,
  added_count INTEGER DEFAULT 0,
  removed_count INTEGER DEFAULT 0,
  uncertain_count INTEGER DEFAULT 0,
  unmatched_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  snapshot_ids_json TEXT DEFAULT '[]',
  error_message TEXT,
  logs_json TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS song_sync_items (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  direction_leg TEXT NOT NULL,
  source_account_id TEXT NOT NULL,
  source_platform TEXT NOT NULL,
  source_track_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  source_artists TEXT NOT NULL,
  source_album TEXT NOT NULL,
  source_duration_ms INTEGER NOT NULL,
  source_isrc TEXT,
  dest_account_id TEXT NOT NULL,
  dest_platform TEXT NOT NULL,
  dest_track_id TEXT,
  dest_title TEXT,
  dest_artists TEXT,
  dest_album TEXT,
  dest_duration_ms INTEGER,
  status TEXT NOT NULL,
  confidence_score REAL,
  match_reason TEXT,
  candidates_json TEXT,
  ai_suggestion_json TEXT,
  last_run_id TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(rule_id, direction_leg, source_track_id)
);

CREATE INDEX IF NOT EXISTS idx_song_sync_items_status ON song_sync_items(status);
CREATE INDEX IF NOT EXISTS idx_song_sync_items_rule ON song_sync_items(rule_id);
CREATE INDEX IF NOT EXISTS idx_song_sync_items_platforms ON song_sync_items(source_platform, dest_platform);
CREATE INDEX IF NOT EXISTS idx_song_sync_items_title ON song_sync_items(source_title);

CREATE TABLE IF NOT EXISTS track_mappings (
  source_platform TEXT NOT NULL,
  source_track_id TEXT NOT NULL,
  dest_platform TEXT NOT NULL,
  dest_track_id TEXT,
  dest_track_json TEXT,
  status TEXT NOT NULL,
  confidence_score REAL,
  verified_by TEXT NOT NULL,
  match_reason TEXT,
  candidates_json TEXT,
  ai_suggestion_json TEXT,
  ai_candidates_hash TEXT,
  expires_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_platform, source_track_id, dest_platform)
);

CREATE TABLE IF NOT EXISTS track_search_cache (
  cache_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  results_json TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_list_cache (
  account_id TEXT PRIMARY KEY,
  playlists_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks_cache (
  account_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  tracks_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(account_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  sync_run_id TEXT,
  reason TEXT NOT NULL,
  track_count INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  tracks_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_snapshots_account ON snapshots(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config_encrypted TEXT NOT NULL,
  events_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_encrypted TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
