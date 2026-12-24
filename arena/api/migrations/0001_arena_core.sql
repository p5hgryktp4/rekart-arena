-- ReKart Arena Gateway — Cloudflare D1 Core Relational Schema (Phase 1)
-- Eliminates Cloudflare KV eventual-consistency RMW races & 50-subrequest ceilings:
--   1. Atomic daily 100-pt UTC+8 quota UPSERT (`daily_quotas`)
--   2. Atomic lease-based judge & replay render queues (`submissions`, `replays`)
--   3. Row-level multi-frequency AI (8ms/16ms/32ms...) + TAS leaderboards (`leaderboard_entries`)
--   4. Relational blob reference integrity (`blobs` <- `submissions.blob_id`, replacing `blob_refs:*`)
--   5. Decoupled public highlights & notification outbox (`highlights`, `notification_outbox`)

CREATE TABLE IF NOT EXISTS teams (
  team_key TEXT PRIMARY KEY,
  team_slug TEXT NOT NULL,
  owner_hash TEXT NOT NULL,
  entry_type TEXT NOT NULL DEFAULT 'model',
  skill_level TEXT,
  bio TEXT NOT NULL DEFAULT '',
  repo_url TEXT,
  model_arch TEXT,
  preferred_driver_id TEXT,
  preferred_color_id INTEGER,
  seeded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teams_owner_hash
  ON teams(owner_hash, seeded);

CREATE TABLE IF NOT EXISTS daily_quotas (
  team_key TEXT NOT NULL,
  utc8_day TEXT NOT NULL,
  used_points INTEGER NOT NULL DEFAULT 0 CHECK (used_points >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (team_key, utc8_day)
);

CREATE TABLE IF NOT EXISTS blobs (
  blob_id TEXT PRIMARY KEY,
  privacy_mode TEXT NOT NULL,
  payload_kind TEXT NOT NULL,
  storage_backend TEXT NOT NULL,
  r2_key TEXT,
  part_count INTEGER NOT NULL DEFAULT 1,
  cipher_chunks INTEGER NOT NULL DEFAULT 1,
  byte_length INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  envelope_header_json TEXT,
  is_permanent INTEGER NOT NULL DEFAULT 0,
  expires_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS upload_sessions (
  upload_id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL UNIQUE,
  team_key TEXT NOT NULL,
  board TEXT NOT NULL,
  track_id TEXT,
  privacy_mode TEXT NOT NULL,
  upload_mode TEXT NOT NULL,
  r2_key TEXT,
  r2_upload_id TEXT,
  part_count INTEGER NOT NULL DEFAULT 1,
  chunk_size_bytes INTEGER NOT NULL DEFAULT 0,
  payload_bytes INTEGER NOT NULL,
  payload_sha256 TEXT NOT NULL,
  cost_points INTEGER NOT NULL,
  session_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires
  ON upload_sessions(expires_at_ms);

CREATE TABLE IF NOT EXISTS upload_parts (
  upload_id TEXT NOT NULL REFERENCES upload_sessions(upload_id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  etag TEXT,
  uploaded_at_ms INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_index)
);

CREATE TABLE IF NOT EXISTS submissions (
  submission_id TEXT PRIMARY KEY,
  source_submission_id TEXT,
  team_key TEXT NOT NULL,
  team_display TEXT NOT NULL,
  blob_id TEXT NOT NULL REFERENCES blobs(blob_id),
  phase TEXT NOT NULL,
  board TEXT NOT NULL,
  track_id TEXT,
  privacy_mode TEXT NOT NULL,
  queue_tier TEXT NOT NULL,
  payload_kind TEXT NOT NULL,
  submission_kind TEXT NOT NULL DEFAULT 'model',
  sync_single_tracks INTEGER NOT NULL DEFAULT 0,
  engine_id TEXT NOT NULL DEFAULT 'rekart_phys',
  kart_id TEXT,
  driver_id TEXT,
  official_color_id INTEGER,
  status TEXT NOT NULL,
  queue_state TEXT NOT NULL DEFAULT 'none', -- none | queued | running | done
  claimed_by TEXT,
  claimed_at_ms INTEGER,
  lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  passed INTEGER,
  finish_time_ms INTEGER,
  tas_tag TEXT,
  decision_step_dt_ms INTEGER,
  cost_points INTEGER NOT NULL DEFAULT 0,
  retention_policy TEXT NOT NULL DEFAULT 'ttl_45d',
  utc8_day TEXT NOT NULL,
  received_at TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  evaluated_at TEXT,
  evaluated_at_ms INTEGER,
  meta_json TEXT NOT NULL,
  eval_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_submissions_judge_claim
  ON submissions(privacy_mode, queue_state, lease_expires_at_ms, received_at_ms);

CREATE INDEX IF NOT EXISTS idx_submissions_team_recent
  ON submissions(team_key, status, received_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_submissions_rollback
  ON submissions(team_key, phase, board, status, passed, finish_time_ms ASC);

CREATE INDEX IF NOT EXISTS idx_submissions_blob_id
  ON submissions(blob_id, status);

CREATE TABLE IF NOT EXISTS leaderboard_entries (
  phase TEXT NOT NULL,
  board TEXT NOT NULL,
  track_id TEXT NOT NULL DEFAULT '',
  entry_key TEXT NOT NULL, -- `<teamKey>:AI:<dt>` | `<teamKey>:TAS` (TT) or `<teamKey>` (Battle)
  team_key TEXT NOT NULL,
  team_display TEXT NOT NULL,
  tas_tag TEXT NOT NULL DEFAULT 'AI',
  decision_step_dt_ms INTEGER,
  submission_id TEXT,
  kart_id TEXT,
  finish_time_ms INTEGER,
  rating REAL,
  rating_delta REAL,
  matches INTEGER,
  wins INTEGER,
  replay_id TEXT,
  has_ksv INTEGER NOT NULL DEFAULT 1,
  replay_count INTEGER NOT NULL DEFAULT 1,
  tas_timing_json TEXT,
  evaluated_at TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (phase, board, track_id, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_lb_tt_rank
  ON leaderboard_entries(phase, board, track_id, finish_time_ms ASC, evaluated_at ASC);

CREATE INDEX IF NOT EXISTS idx_lb_battle_rank
  ON leaderboard_entries(phase, board, rating DESC, wins DESC, evaluated_at ASC);

CREATE TABLE IF NOT EXISTS battle_board_meta (
  phase TEXT NOT NULL,
  board TEXT NOT NULL,
  updated_at TEXT,
  last_battle_at TEXT,
  last_roster_digest TEXT,
  last_batch_id TEXT,
  last_rounds INTEGER,
  last_runner_id TEXT,
  recent_batch_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (phase, board)
);

CREATE TABLE IF NOT EXISTS battle_pool_slots (
  phase TEXT NOT NULL,
  board TEXT NOT NULL,
  team_key TEXT NOT NULL,
  team_display TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  blob_id TEXT NOT NULL,
  kart_id TEXT,
  driver_id TEXT,
  official_color_id INTEGER,
  privacy_mode TEXT NOT NULL,
  qualifier_time_ms INTEGER,
  tas_tag TEXT NOT NULL DEFAULT 'AI',
  decision_step_dt_ms INTEGER NOT NULL DEFAULT 16,
  activated_at TEXT NOT NULL,
  activated_at_ms INTEGER NOT NULL,
  slot_json TEXT NOT NULL,
  PRIMARY KEY (phase, board, team_key)
);

CREATE INDEX IF NOT EXISTS idx_battle_pool_order
  ON battle_pool_slots(phase, board, qualifier_time_ms ASC, activated_at ASC);

CREATE TABLE IF NOT EXISTS replays (
  replay_id TEXT PRIMARY KEY,
  submission_id TEXT,
  board TEXT NOT NULL,
  track_id TEXT NOT NULL,
  team TEXT NOT NULL,
  kart_id TEXT NOT NULL DEFAULT 'demo_kart',
  driver_id TEXT,
  official_color_id INTEGER,
  engine_id TEXT NOT NULL DEFAULT 'rekart_phys',
  engine_sha256 TEXT NOT NULL DEFAULT '',
  tas_tag TEXT NOT NULL DEFAULT 'AI',
  finish_time_ms INTEGER,
  duration_ms INTEGER,
  laps INTEGER NOT NULL DEFAULT 1,
  step_dt_ms INTEGER NOT NULL DEFAULT 16,
  status TEXT NOT NULL DEFAULT 'staged', -- staged | ready | render_failed
  render_queue_state TEXT NOT NULL DEFAULT 'none', -- none | queued | rendering | done | failed
  worker_id TEXT,
  lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
  render_attempts INTEGER NOT NULL DEFAULT 0,
  render_error TEXT,
  enqueued_at_ms INTEGER,
  recorded_at TEXT,
  published_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  ksvx_asset_json TEXT,
  ksv_asset_json TEXT,
  video_asset_json TEXT,
  video_chase_asset_json TEXT,
  poster_asset_json TEXT,
  poster_webp_asset_json TEXT,
  meta_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_replays_render_claim
  ON replays(render_queue_state, lease_expires_at_ms, enqueued_at_ms ASC);

CREATE INDEX IF NOT EXISTS idx_replays_public_index
  ON replays(status, board, track_id, published_at_ms DESC);

CREATE TABLE IF NOT EXISTS highlights (
  event_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL,
  board TEXT NOT NULL,
  track_id TEXT,
  kind TEXT NOT NULL,
  team_key TEXT NOT NULL,
  team_display TEXT NOT NULL,
  tas_tag TEXT NOT NULL DEFAULT 'AI',
  evaluated_at TEXT NOT NULL,
  evaluated_at_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_highlights_phase_recent
  ON highlights(phase, evaluated_at_ms DESC);

CREATE TABLE IF NOT EXISTS notification_outbox (
  event_id TEXT NOT NULL REFERENCES highlights(event_id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  phase TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed | skipped_expired
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (event_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending_due
  ON notification_outbox(channel, phase, status, next_attempt_at_ms ASC);

CREATE TABLE IF NOT EXISTS ephemeral_locks (
  lock_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ephemeral_locks_expires
  ON ephemeral_locks(expires_at_ms);
