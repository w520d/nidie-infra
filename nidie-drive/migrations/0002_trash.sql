-- Nidie Drive D1 schema v2: recycle bin
-- Deleted entries are moved under the R2 prefix .trash/<id>/<original key>,
-- one row per top-level deleted file/folder.
CREATE TABLE IF NOT EXISTS trash (
  id TEXT PRIMARY KEY,
  original_key TEXT NOT NULL,
  trash_prefix TEXT NOT NULL,
  is_folder INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trash_deleted ON trash(deleted_at DESC);
