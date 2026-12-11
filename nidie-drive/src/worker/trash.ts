// Recycle bin: deleted files/folders are moved under the R2 prefix
// .trash/<id>/<original key> and recorded in the D1 `trash` table, one row
// per top-level deleted entry. Entries older than 30 days are purged
// opportunistically whenever the trash (or stats) is read — no cron needed
// for a single-user drive.
//
// Stats semantics: usedBytes includes trash objects (they still occupy R2
// quota); fileCount counts only live files. Moving to trash therefore only
// decrements fileCount; purging decrements usedBytes.

import { generateShareId } from './crypto';
import { deleteThumbs } from './thumbs';
import type { Env } from './env';
import {
  HttpError,
  adjustStats,
  baseName,
  copyObject,
  isPlaceholder,
  listAllObjects,
} from './util';

export const TRASH_PREFIX = '.trash/';
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface TrashRow {
  id: string;
  original_key: string;
  trash_prefix: string;
  is_folder: number;
  size: number;
  file_count: number;
  deleted_at: number;
}

export function trashView(row: TrashRow) {
  return {
    id: row.id,
    originalKey: row.original_key,
    name: baseName(row.original_key),
    isFolder: row.is_folder === 1,
    size: row.size,
    fileCount: row.file_count,
    deletedAt: new Date(row.deleted_at).toISOString(),
    expiresAt: new Date(row.deleted_at + TRASH_RETENTION_MS).toISOString(),
  };
}

/** Revoke shares pointing at a key (or inside a folder) being trashed. */
async function revokeSharesFor(env: Env, key: string, isFolder: boolean): Promise<void> {
  if (isFolder) {
    await env.DB.prepare(
      'UPDATE shares SET revoked = 1 WHERE revoked = 0 AND (r2_key = ? OR substr(r2_key, 1, ?) = ?)',
    )
      .bind(key, key.length, key)
      .run();
  } else {
    await env.DB.prepare('UPDATE shares SET revoked = 1 WHERE revoked = 0 AND r2_key = ?')
      .bind(key)
      .run();
  }
}

/**
 * Move one file or folder (key ending in "/" = folder; a bare key that only
 * exists as a folder prefix is also accepted) into the recycle bin.
 * Returns the trash row, or null when nothing existed at the key.
 */
export async function moveToTrash(env: Env, key: string): Promise<TrashRow | null> {
  const bucket = env.DRIVE;
  let isFolder = key.endsWith('/');
  let objects: R2Object[] = [];

  if (isFolder) {
    objects = (await listAllObjects(bucket, key)).objects;
  } else {
    const head = await bucket.head(key);
    if (head && !isPlaceholder(head)) {
      objects = [head];
    } else {
      // Tolerate a folder key sent without the trailing slash.
      const listed = (await listAllObjects(bucket, `${key}/`)).objects;
      if (listed.length > 0) {
        isFolder = true;
        key = `${key}/`;
        objects = listed;
      } else if (head) {
        objects = [head];
        isFolder = true;
        key = `${key}/`;
      }
    }
  }
  if (objects.length === 0) return null;

  const id = generateShareId(16);
  const trashPrefix = `${TRASH_PREFIX}${id}/`;
  let size = 0;
  let fileCount = 0;
  for (const obj of objects) {
    await copyObject(bucket, obj.key, trashPrefix + obj.key);
    if (!isPlaceholder(obj)) {
      size += obj.size;
      fileCount += 1;
    }
  }

  const row: TrashRow = {
    id,
    original_key: key,
    trash_prefix: trashPrefix,
    is_folder: isFolder ? 1 : 0,
    size,
    file_count: fileCount,
    deleted_at: Date.now(),
  };
  await env.DB.prepare(
    `INSERT INTO trash (id, original_key, trash_prefix, is_folder, size, file_count, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.id, row.original_key, row.trash_prefix, row.is_folder, row.size, row.file_count, row.deleted_at)
    .run();
  await revokeSharesFor(env, key, isFolder);
  // Thumbnails do not follow files into the bin (restore falls back to
  // icon/original until re-upload; documented lazy regeneration).
  await deleteThumbs(bucket, env.DB, objects.map((o) => o.key));
  // Bytes stay counted (still in R2); live file count drops.
  await adjustStats(env.DB, 0, -fileCount);
  return row;
}

async function getTrashRow(env: Env, id: string): Promise<TrashRow | null> {
  return env.DB.prepare('SELECT * FROM trash WHERE id = ?').bind(id).first<TrashRow>();
}

/** Permanently delete one trash entry (objects + row + stats). */
export async function purgeTrashEntry(env: Env, row: TrashRow): Promise<void> {
  const { objects } = await listAllObjects(env.DRIVE, row.trash_prefix);
  const keys = objects.map((o) => o.key);
  for (let i = 0; i < keys.length; i += 1000) {
    await env.DRIVE.delete(keys.slice(i, i + 1000));
  }
  await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(row.id).run();
  await adjustStats(env.DB, -row.size, 0);
}

/** Purge entries past the 30-day retention. Returns how many were purged. */
export async function cleanupExpiredTrash(env: Env): Promise<number> {
  let rows: TrashRow[] = [];
  try {
    const result = await env.DB.prepare('SELECT * FROM trash WHERE deleted_at < ?')
      .bind(Date.now() - TRASH_RETENTION_MS)
      .all<TrashRow>();
    rows = result.results;
  } catch {
    return 0; // trash table not migrated yet
  }
  for (const row of rows) await purgeTrashEntry(env, row);
  return rows.length;
}

export async function listTrash(env: Env): Promise<TrashRow[]> {
  await cleanupExpiredTrash(env);
  const result = await env.DB.prepare('SELECT * FROM trash ORDER BY deleted_at DESC').all<TrashRow>();
  return result.results;
}

/** Pick a restore target that does not clash, suffixing " (恢复)" / " (恢复 2)"… */
async function freeRestoreKey(bucket: R2Bucket, originalKey: string, isFolder: boolean): Promise<string> {
  const exists = async (key: string): Promise<boolean> => {
    if (isFolder) {
      const listing = await bucket.list({ prefix: key, limit: 1 });
      return listing.objects.length > 0 || listing.delimitedPrefixes.length > 0;
    }
    return (await bucket.head(key)) !== null;
  };
  if (!(await exists(originalKey))) return originalKey;

  const trimmed = isFolder ? originalKey.slice(0, -1) : originalKey;
  const slash = trimmed.lastIndexOf('/');
  const dir = slash >= 0 ? trimmed.slice(0, slash + 1) : '';
  const name = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const dot = isFolder ? -1 : name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (恢复)' : ` (恢复 ${n})`;
    const candidate = `${dir}${stem}${suffix}${ext}${isFolder ? '/' : ''}`;
    if (!(await exists(candidate))) return candidate;
  }
}

/**
 * Restore one trash entry to its original path (auto-renamed on conflict).
 * Shares revoked when the entry was trashed are NOT restored.
 */
export async function restoreTrashEntry(
  env: Env,
  id: string,
): Promise<{ restoredKey: string; renamed: boolean }> {
  const row = await getTrashRow(env, id);
  if (!row) throw new HttpError(404, '回收站条目不存在');
  const isFolder = row.is_folder === 1;
  const target = await freeRestoreKey(env.DRIVE, row.original_key, isFolder);

  const { objects } = await listAllObjects(env.DRIVE, row.trash_prefix);
  if (objects.length === 0) {
    // Objects already gone (manual bucket surgery): drop the stale row.
    await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(row.id).run();
    await adjustStats(env.DB, -row.size, 0);
    throw new HttpError(404, '回收站中的文件已不存在');
  }
  for (const obj of objects) {
    const relative = obj.key.slice(row.trash_prefix.length); // original key
    const destination = isFolder
      ? target + relative.slice(row.original_key.length)
      : target;
    await copyObject(env.DRIVE, obj.key, destination);
  }
  await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(row.id).run();
  await adjustStats(env.DB, 0, row.file_count);
  return { restoredKey: target, renamed: target !== row.original_key };
}

export async function deleteTrashEntry(env: Env, id: string): Promise<void> {
  const row = await getTrashRow(env, id);
  if (!row) throw new HttpError(404, '回收站条目不存在');
  await purgeTrashEntry(env, row);
}

export async function emptyTrash(env: Env): Promise<number> {
  const result = await env.DB.prepare('SELECT * FROM trash').all<TrashRow>();
  for (const row of result.results) await purgeTrashEntry(env, row);
  return result.results.length;
}
