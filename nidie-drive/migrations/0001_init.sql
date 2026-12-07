-- Nidie Drive D1 schema
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  is_folder INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT,
  expires_at INTEGER,
  max_downloads INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shares_created ON shares(created_at DESC);

CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL,
  success INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_ts ON login_attempts(ip, ts DESC);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('used_bytes', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('file_count', '0');
