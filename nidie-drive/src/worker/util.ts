// Shared helpers: path validation, content types, Range serving, R2 listing
// and D1 usage statistics.
//
// Directory browsing via R2 `list({ delimiter: '/' })` and Range responses
// built from `get(key, { range })` follow the general approach used by
// r2-explorer (https://github.com/G4brym/R2-Explorer, MIT); the code here is
// written from scratch for this project.

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function errorJson(status: number, message: string): Response {
  // Errors bypass the global header middleware when thrown, so seal here:
  // nosniff + sandbox + no-store on every JSON error (2026-12-11).
  return Response.json(
    { error: message },
    {
      status,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        'Cache-Control': 'private, no-store',
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Path validation. Keys are relative R2 keys: never absolute, no "." or ".."
// segments, no empty segments (a single trailing "/" marks a folder).
// ---------------------------------------------------------------------------

export function validateKey(key: unknown, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof key !== 'string') throw new HttpError(400, '路径不合法');
  if (key === '') {
    if (opts.allowEmpty) return '';
    throw new HttpError(400, '路径不能为空');
  }
  if (key.length > 1024) throw new HttpError(400, '路径过长');
  if (key.startsWith('/')) throw new HttpError(400, '路径不能以 / 开头');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(key)) throw new HttpError(400, '路径包含非法字符');
  const segments = key.split('/');
  // The recycle bin lives under .trash/ and must never be reachable through
  // the file APIs or WebDAV; internal trash code uses raw keys directly.
  if (segments[0] === '.trash' || segments[0] === '.thumbs') throw new HttpError(400, '路径不合法');
  segments.forEach((segment, i) => {
    if (segment === '..' || segment === '.') throw new HttpError(400, '路径包含非法片段');
    if (segment === '' && i !== segments.length - 1) {
      throw new HttpError(400, '路径包含空片段');
    }
  });
  return key;
}

/** Normalize a directory prefix: "" stays "", otherwise ends with "/". */
export function normalizePrefix(prefix: unknown): string {
  const key = validateKey(prefix ?? '', { allowEmpty: true });
  if (key === '') return '';
  return key.endsWith('/') ? key : `${key}/`;
}

/** Validate a file key (must not be a folder placeholder). */
export function validateFileKey(key: unknown): string {
  const valid = validateKey(key);
  if (valid.endsWith('/')) throw new HttpError(400, '文件路径不能以 / 结尾');
  return valid;
}

export function baseName(key: string): string {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function isPlaceholder(obj: { key: string; size: number }): boolean {
  return obj.key.endsWith('/') && obj.size === 0;
}

// ---------------------------------------------------------------------------
// Content types inferred from extension (stored metadata may be generic when
// a file arrived through multipart upload without an explicit type).
// ---------------------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  // images
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  ico: 'image/x-icon', heic: 'image/heic', heif: 'image/heif', tiff: 'image/tiff',
  // documents / text
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8', markdown: 'text/markdown; charset=utf-8',
  log: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8', xml: 'application/xml; charset=utf-8',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', ts: 'text/typescript; charset=utf-8',
  tsx: 'text/typescript; charset=utf-8', jsx: 'text/javascript; charset=utf-8',
  py: 'text/x-python; charset=utf-8', java: 'text/x-java; charset=utf-8',
  c: 'text/x-c; charset=utf-8', h: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++; charset=utf-8', go: 'text/x-go; charset=utf-8',
  rs: 'text/rust; charset=utf-8', sh: 'text/x-shellscript; charset=utf-8',
  yml: 'application/yaml; charset=utf-8', yaml: 'application/yaml; charset=utf-8',
  toml: 'application/toml; charset=utf-8', ini: 'text/plain; charset=utf-8',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  epub: 'application/epub+zip',
  // audio / video
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/opus',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', m4v: 'video/mp4',
  // archives / misc
  zip: 'application/zip', rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed', tar: 'application/x-tar',
  gz: 'application/gzip', bz2: 'application/x-bzip2', xz: 'application/x-xz',
  wasm: 'application/wasm',
};

export function contentTypeFor(key: string, stored?: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  if (ext && ext !== key.toLowerCase() && CONTENT_TYPES[ext]) return CONTENT_TYPES[ext];
  if (stored && stored !== 'application/octet-stream') return stored;
  return stored ?? 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// Range handling
// ---------------------------------------------------------------------------

export interface ParsedRange {
  start: number;
  end: number; // inclusive
  /** true for suffix ranges ("bytes=-500"), which have no explicit start */
  suffix: boolean;
}

/**
 * Parse a single-range `Range` header against the object size.
 * Returns null when the header is absent/malformed/multi-range (serve 200,
 * which RFC 9110 permits). Throws HttpError(416) for unsatisfiable ranges.
 */
export function parseRange(header: string | null, size: number): ParsedRange | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return null;
  if (size === 0) throw new HttpError(416, '请求范围不满足');
  if (startStr === '') {
    const suffixLength = Number.parseInt(endStr, 10);
    if (suffixLength <= 0) throw new HttpError(416, '请求范围不满足');
    return { start: Math.max(0, size - suffixLength), end: size - 1, suffix: true };
  }
  const start = Number.parseInt(startStr, 10);
  if (start >= size) throw new HttpError(416, '请求范围不满足');
  const end = endStr === '' ? size - 1 : Math.min(Number.parseInt(endStr, 10), size - 1);
  if (end < start) throw new HttpError(416, '请求范围不满足');
  return { start, end, suffix: false };
}

function contentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * Stream an R2 object as a download/preview response, honoring a parsed
 * Range. Returns null when the object does not exist.
 */
export async function serveObject(
  bucket: R2Bucket,
  key: string,
  range: ParsedRange | null,
  disposition: 'inline' | 'attachment',
): Promise<Response | null> {
  const object = range
    ? await bucket.get(key, {
        range: { offset: range.start, length: range.end - range.start + 1 },
      })
    : await bucket.get(key);
  if (!object) return null;

  const headers = new Headers();
  headers.set('Content-Type', contentTypeFor(key, object.httpMetadata?.contentType));
  // Dangerous extensions are never rendered inline on this origin, even in
  // preview: force attachment (CSP sandbox below is the second layer).
  const dangerous = /\.(html?|svg|xml|xhtml|mhtml|js|mjs)$/i.test(key);
  headers.set(
    'Content-Disposition',
    contentDisposition(dangerous ? 'attachment' : disposition, baseName(key)),
  );
  headers.set('Accept-Ranges', 'bytes');
  headers.set('ETag', object.httpEtag);
  headers.set('Last-Modified', object.uploaded.toUTCString());
  // Private content: never let a shared cache serve it past auth/expiry.
  // CSP sandbox neutralizes stored-XSS via uploaded HTML/SVG previewed
  // inline on this origin (lesson from open-source R2 managers).
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Content-Security-Policy', 'sandbox');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (range) {
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${object.size}`);
    headers.set('Content-Length', String(range.end - range.start + 1));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(object.size));
  return new Response(object.body, { status: 200, headers });
}

/**
 * R2 `put` only accepts streams with a known length; wrap a body stream in a
 * FixedLengthStream so uploads/copies can stream without buffering in memory.
 */
export function fixedLengthStream(body: ReadableStream, length: number): ReadableStream {
  const stream = new FixedLengthStream(length);
  // Errors surface through the readable side (and thus the R2 put) as well.
  body.pipeTo(stream.writable).catch(() => undefined);
  return stream.readable;
}

/**
 * Copy an object to a new key and delete the original (R2 has no server-side
 * copy). Streams through the Worker with a known-length body.
 */
export async function copyObject(bucket: R2Bucket, from: string, to: string): Promise<void> {
  const object = await bucket.get(from);
  if (!object) throw new HttpError(404, `文件不存在：${from}`);
  await bucket.put(to, fixedLengthStream(object.body, object.size), {
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
  });
  await bucket.delete(from);
}

// ---------------------------------------------------------------------------
// R2 listing helpers (cursor pagination)
// ---------------------------------------------------------------------------

export interface DirectoryListing {
  folders: string[]; // full prefixes, each ending with "/"
  files: R2Object[];
}

export async function listDirectory(bucket: R2Bucket, prefix: string): Promise<DirectoryListing> {
  const folders: string[] = [];
  const files: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const result = await bucket.list({ prefix, delimiter: '/', limit: 1000, cursor });
    folders.push(...result.delimitedPrefixes);
    for (const obj of result.objects) {
      if (!isPlaceholder(obj)) files.push(obj);
    }
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
  folders.sort();
  files.sort((a, b) => a.key.localeCompare(b.key));
  return { folders, files };
}

/** Every object under a prefix (no delimiter), paginated. */
export async function listAllObjects(
  bucket: R2Bucket,
  prefix: string,
  maxObjects = Number.POSITIVE_INFINITY,
): Promise<{ objects: R2Object[]; truncated: boolean }> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const result = await bucket.list({ prefix, limit: 1000, cursor });
    objects.push(...result.objects);
    if (objects.length >= maxObjects) {
      return { objects: objects.slice(0, maxObjects), truncated: true };
    }
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
  return { objects, truncated: false };
}

export function fileEntry(obj: R2Object, keyOverride?: string) {
  const key = keyOverride ?? obj.key;
  return {
    key,
    name: baseName(obj.key),
    size: obj.size,
    uploaded: obj.uploaded.toISOString(),
    contentType: contentTypeFor(obj.key, obj.httpMetadata?.contentType),
  };
}

// ---------------------------------------------------------------------------
// Usage statistics in D1 `meta` (used_bytes / file_count).
// Folder placeholders never count. Deltas are applied atomically in SQL and
// clamped at zero; POST /api/stats/recalibrate repairs any drift.
// ---------------------------------------------------------------------------

export const QUOTA_BYTES = 10_737_418_240; // 10 GiB
export const WARN_BYTES = 9_126_805_504; // 8.5 GiB
/** Hard upload fuse: refuse new uploads once usage would cross 8.5GiB. */
export async function assertCapacity(db: D1Database, incomingBytes: number, replacingBytes = 0): Promise<void> {
  const stats = await getStats(db);
  if (stats.usedBytes - replacingBytes + Math.max(0, incomingBytes) > WARN_BYTES) {
    throw new HttpError(413, '存储空间已达 8.5GB 安全上限，请先清理或扩容');
  }
}

export async function getStats(db: D1Database) {
  const rows = await db
    .prepare("SELECT key, value FROM meta WHERE key IN ('used_bytes', 'file_count')")
    .all<{ key: string; value: string }>();
  let usedBytes = 0;
  let fileCount = 0;
  for (const row of rows.results) {
    if (row.key === 'used_bytes') usedBytes = Number.parseInt(row.value, 10) || 0;
    if (row.key === 'file_count') fileCount = Number.parseInt(row.value, 10) || 0;
  }
  // usedBytes includes recycle-bin objects (they still occupy R2); the trash
  // share is reported separately so the UI can call it out.
  let trashBytes = 0;
  let trashCount = 0;
  try {
    const trash = await db
      .prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS n FROM trash')
      .first<{ bytes: number; n: number }>();
    trashBytes = trash?.bytes ?? 0;
    trashCount = trash?.n ?? 0;
  } catch {
    // trash table not migrated yet
  }
  return {
    usedBytes,
    fileCount,
    trashBytes,
    trashCount,
    quotaBytes: QUOTA_BYTES,
    warnBytes: WARN_BYTES,
  };
}

export async function adjustStats(
  db: D1Database,
  deltaBytes: number,
  deltaCount: number,
): Promise<void> {
  if (deltaBytes === 0 && deltaCount === 0) return;
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('used_bytes', '0')"),
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('file_count', '0')"),
    db
      .prepare(
        "UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) + ?) AS TEXT) WHERE key = 'used_bytes'",
      )
      .bind(deltaBytes),
    db
      .prepare(
        "UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) + ?) AS TEXT) WHERE key = 'file_count'",
      )
      .bind(deltaCount),
  ]);
}

export async function setStats(db: D1Database, usedBytes: number, fileCount: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('used_bytes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(String(usedBytes)),
    db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('file_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(String(fileCount)),
  ]);
}

// ---------------------------------------------------------------------------
// Auth rate limiting (login_attempts table; shared by web login, share
// password checks and WebDAV Basic Auth). Keys are namespaced by caller.
// ---------------------------------------------------------------------------

export const LOGIN_WINDOW_MS = 10 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 10;

export async function recentFailures(db: D1Database, key: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND success = 0 AND ts > ?')
    .bind(key, Date.now() - LOGIN_WINDOW_MS)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** All attempts (success + failure) in a window — public-endpoint rate cap. */
export async function recentAttempts(db: D1Database, key: string, windowMs: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ts > ?')
    .bind(key, Date.now() - windowMs)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function recordAttempt(db: D1Database, key: string, success: boolean): Promise<void> {
  await db.batch([
    db
      .prepare('INSERT INTO login_attempts (ip, ts, success) VALUES (?, ?, ?)')
      .bind(key, Date.now(), success ? 1 : 0),
    // Opportunistic cleanup so the table cannot grow unbounded.
    db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(Date.now() - 24 * 60 * 60 * 1000),
  ]);
}

// ---------------------------------------------------------------------------
// Misc request helpers
// ---------------------------------------------------------------------------

export function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return cookies;
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as unknown;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  throw new HttpError(400, '请求体不是合法 JSON');
}

/** Workers Cache API (caches.default is not in DOM lib types). */
export const edgeCache = (): Cache => (caches as unknown as { default: Cache }).default;
