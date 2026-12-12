// WebDAV interface (RFC 4918, class 1) over the same R2 bucket, so the drive
// can be mounted from NAS file managers, RaiDrive, rclone, Infuse, etc.
//
// - Endpoint: /dav/  (everything below maps to R2 keys; .trash/ is hidden)
// - Auth: HTTP Basic with dedicated credentials (WEBDAV_USER /
//   WEBDAV_PASSWORD secrets), separate from the web admin login. Resetting
//   the password in the settings UI stores a PBKDF2 hash in D1 meta which
//   then takes precedence. Failures are rate-limited like web login.
// - DELETE moves entries to the recycle bin, same as the web UI.
// - PUT streams the body into R2 (multipart for large/unknown-length
//   bodies). Note the platform cap: Cloudflare rejects request bodies over
//   100MB on the free plan before they reach the Worker, so a single WebDAV
//   PUT is limited to 100MB; larger files go through the web UI's chunked
//   upload. LOCK/UNLOCK/PROPPATCH are not supported (DAV class 1 only).

import { constantTimeEqual, verifyPassword } from './crypto';
import type { Env } from './env';
import { moveToTrash } from './trash';
import {
  HttpError,
  LOGIN_MAX_FAILURES,
  adjustStats,
  baseName,
  contentTypeFor,
  copyObject,
  fixedLengthStream,
  getStats,
  isPlaceholder,
  listAllObjects,
  listDirectory,
  parseRange,
  recentFailures,
  recordAttempt,
  serveObject,
  validateKey,
} from './util';

const DAV_PREFIX = '/dav';
const ALLOW = 'OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE';
const MULTIPART_PART_SIZE = 16 * 1024 * 1024;

// CORS for browser-based WebDAV clients (Obsidian Remotely Save etc.).
// Desktop Obsidian sends Origin app://obsidian.md, mobile (Capacitor)
// capacitor://localhost, local dev http://localhost[:port]. Auth is an
// explicit Basic Authorization header (no cookies), so reflecting these
// exact allow-listed origins is safe; everything else gets no CORS grant.
const CORS_EXACT_ORIGINS = new Set([
  'app://obsidian.md',
  'capacitor://localhost',
  'http://localhost',
]);
const CORS_LOCALHOST_RE = /^http:\/\/localhost:\d{1,5}$/;
const CORS_ALLOW_HEADERS =
  'Authorization, Content-Type, Depth, Destination, Overwrite, Range, ' +
  'If-Match, If-None-Match, If-Modified-Since, If-Unmodified-Since';
const CORS_EXPOSE_HEADERS =
  'ETag, DAV, Allow, Content-Length, Content-Range, Accept-Ranges, Last-Modified';

function corsOrigin(request: Request): string | null {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  return CORS_EXACT_ORIGINS.has(origin) || CORS_LOCALHOST_RE.test(origin)
    ? origin
    : null;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': ALLOW,
    'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
    'Access-Control-Expose-Headers': CORS_EXPOSE_HEADERS,
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function withCors(response: Response, origin: string | null): Response {
  if (!origin) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(origin))) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function davResponse(status: number, body: string | null, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      DAV: '1', Allow: ALLOW,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cache-Control': 'private, no-store',
      ...headers,
    },
  });
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** /dav/a%20b/中文.txt -> "a b/中文.txt" ("" for the root). */
function keyFromPath(pathname: string): string {
  const rest = pathname === DAV_PREFIX ? '' : pathname.slice(DAV_PREFIX.length + 1);
  if (rest === '') return '';
  const decoded = rest
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new HttpError(400, '路径编码不合法');
      }
    })
    .join('/');
  // Collections are addressed with a trailing slash; normalize it away here
  // and let each method decide file-vs-folder from the bucket contents.
  const trimmed = decoded.endsWith('/') ? decoded.slice(0, -1) : decoded;
  return validateKey(trimmed, { allowEmpty: true });
}

function hrefFor(key: string, isCollection: boolean): string {
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  return `${DAV_PREFIX}/${encoded}${isCollection && key !== '' ? '/' : ''}`;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export function webdavConfigured(env: Env): boolean {
  return Boolean(env.WEBDAV_USER && env.WEBDAV_PASSWORD);
}

async function checkCredentials(env: Env, user: string, password: string): Promise<boolean> {
  if (!env.WEBDAV_USER || !env.WEBDAV_PASSWORD) return false;
  const userOk = await constantTimeEqual(user, env.WEBDAV_USER);
  // A password reset from the settings UI stores a hash in D1 meta; when
  // present it replaces the secret (Workers cannot rewrite their own
  // secrets without a Cloudflare API token).
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'webdav_password_hash'")
    .first<{ value: string }>()
    .catch(() => null);
  const passOk = row?.value
    ? await verifyPassword(password, row.value)
    : await constantTimeEqual(password, env.WEBDAV_PASSWORD);
  return userOk && passOk;
}

async function authenticate(env: Env, request: Request): Promise<Response | null> {
  if (!webdavConfigured(env)) {
    return davResponse(503, 'WebDAV 未启用');
  }
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const throttleKey = `dav:${ip}`;
  if ((await recentFailures(env.DB, throttleKey)) >= LOGIN_MAX_FAILURES) {
    return davResponse(429, '登录失败次数过多，请 10 分钟后再试');
  }
  const header = request.headers.get('authorization') ?? '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  let user = '';
  let password = '';
  if (match) {
    try {
      const decoded = atob(match[1]);
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        user = decoded.slice(0, idx);
        password = decoded.slice(idx + 1);
      }
    } catch {
      // malformed base64 -> treated as no credentials
    }
  }
  if (!match || !(await checkCredentials(env, user, password))) {
    // Only count actual credential attempts, not the initial anonymous
    // probe every WebDAV client sends before prompting for a password.
    if (match) await recordAttempt(env.DB, throttleKey, false);
    return davResponse(401, '需要 WebDAV 账号密码', {
      'WWW-Authenticate': 'Basic realm="Nidie Drive WebDAV", charset="UTF-8"',
    });
  }
  return null;
}

// ---------------------------------------------------------------------------
// Resource resolution
// ---------------------------------------------------------------------------

type Resource =
  | { kind: 'collection'; key: string } // key "" = root, else no trailing slash
  | { kind: 'file'; key: string; object: R2Object };

async function resolveResource(bucket: R2Bucket, key: string): Promise<Resource | null> {
  if (key === '') return { kind: 'collection', key: '' };
  const head = await bucket.head(key);
  if (head && !isPlaceholder(head)) return { kind: 'file', key, object: head };
  const prefix = `${key}/`;
  const listing = await bucket.list({ prefix, limit: 1 });
  if (head || listing.objects.length > 0 || listing.delimitedPrefixes.length > 0) {
    return { kind: 'collection', key };
  }
  return null;
}

function propfindEntry(
  key: string,
  isCollection: boolean,
  object?: R2Object,
  quota?: { usedBytes: number; quotaBytes: number },
): string {
  const displayName = key === '' ? 'Nidie Drive' : baseName(key);
  const parts = [
    '<D:response>',
    `<D:href>${xmlEscape(hrefFor(key, isCollection))}</D:href>`,
    '<D:propstat><D:prop>',
    `<D:displayname>${xmlEscape(displayName)}</D:displayname>`,
    isCollection
      ? '<D:resourcetype><D:collection/></D:resourcetype>'
      : '<D:resourcetype/>',
  ];
  if (!isCollection && object) {
    parts.push(
      `<D:getcontentlength>${object.size}</D:getcontentlength>`,
      `<D:getcontenttype>${xmlEscape(contentTypeFor(key, object.httpMetadata?.contentType))}</D:getcontenttype>`,
      `<D:getlastmodified>${object.uploaded.toUTCString()}</D:getlastmodified>`,
      `<D:getetag>${xmlEscape(object.httpEtag)}</D:getetag>`,
    );
  }
  if (quota) {
    parts.push(
      `<D:quota-used-bytes>${quota.usedBytes}</D:quota-used-bytes>`,
      `<D:quota-available-bytes>${Math.max(0, quota.quotaBytes - quota.usedBytes)}</D:quota-available-bytes>`,
    );
  }
  parts.push(
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>',
    '</D:response>',
  );
  return parts.join('');
}

async function handlePropfind(env: Env, request: Request, key: string): Promise<Response> {
  const resource = await resolveResource(env.DRIVE, key);
  if (!resource) return davResponse(404, '未找到');
  const depth = request.headers.get('depth') ?? '1';
  const entries: string[] = [];

  if (resource.kind === 'file') {
    entries.push(propfindEntry(key, false, resource.object));
  } else {
    const quota =
      key === '' ? await getStats(env.DB).catch(() => undefined) : undefined;
    entries.push(propfindEntry(key, true, undefined, quota));
    if (depth !== '0') {
      const prefix = key === '' ? '' : `${key}/`;
      const { folders, files } = await listDirectory(env.DRIVE, prefix);
      for (const folderPrefix of folders) {
        if (folderPrefix === '.trash/' || folderPrefix === '.thumbs/') continue; // internal prefixes stay hidden
        entries.push(propfindEntry(folderPrefix.slice(0, -1), true));
      }
      for (const file of files) {
        entries.push(propfindEntry(file.key, false, file));
      }
    }
  }

  const xml =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<D:multistatus xmlns:D="DAV:">' +
    entries.join('') +
    '</D:multistatus>';
  return davResponse(207, xml, { 'Content-Type': 'application/xml; charset=utf-8' });
}

// ---------------------------------------------------------------------------
// PUT (streaming; multipart for large or unknown-length bodies)
// ---------------------------------------------------------------------------

async function ensureParentPlaceholders(bucket: R2Bucket, key: string): Promise<void> {
  const segments = key.split('/');
  let prefix = '';
  for (let i = 0; i < segments.length - 1; i++) {
    prefix += `${segments[i]}/`;
    if (!(await bucket.head(prefix))) {
      await bucket.put(prefix, new ArrayBuffer(0), {
        httpMetadata: { contentType: 'application/x-directory' },
      });
    }
  }
}

async function putViaMultipart(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  contentType: string,
): Promise<R2Object> {
  const upload = await bucket.createMultipartUpload(key, {
    httpMetadata: { contentType },
  });
  const parts: R2UploadedPart[] = [];
  const reader = body.getReader();
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let partNumber = 1;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        buffered.push(value);
        bufferedBytes += value.byteLength;
      }
      if (bufferedBytes >= MULTIPART_PART_SIZE || (done && bufferedBytes > 0)) {
        const chunk = new Uint8Array(bufferedBytes);
        let offset = 0;
        for (const piece of buffered) {
          chunk.set(piece, offset);
          offset += piece.byteLength;
        }
        buffered = [];
        bufferedBytes = 0;
        parts.push(await upload.uploadPart(partNumber++, chunk));
      }
      if (done) break;
    }
    if (parts.length === 0) {
      // Empty file: multipart needs at least one part.
      parts.push(await upload.uploadPart(1, new ArrayBuffer(0)));
    }
    return await upload.complete(parts);
  } catch (err) {
    await upload.abort().catch(() => undefined);
    throw err;
  }
}

async function handlePut(env: Env, request: Request, key: string): Promise<Response> {
  if (key === '') return davResponse(405, '不能覆盖根目录');
  const existing = await resolveResource(env.DRIVE, key);
  if (existing?.kind === 'collection') {
    return davResponse(405, '目标是文件夹');
  }
  await ensureParentPlaceholders(env.DRIVE, key);
  const contentType = request.headers.get('content-type') ?? contentTypeFor(key);
  const contentLength = Number(request.headers.get('content-length') ?? 'NaN');
  const body = request.body;

  let object: R2Object;
  if (!body || contentLength === 0) {
    object = await env.DRIVE.put(key, new ArrayBuffer(0), {
      httpMetadata: { contentType },
    });
  } else if (Number.isFinite(contentLength) && contentLength <= MULTIPART_PART_SIZE) {
    object = await env.DRIVE.put(key, fixedLengthStream(body, contentLength), {
      httpMetadata: { contentType },
    });
  } else {
    object = await putViaMultipart(env.DRIVE, key, body, contentType);
  }

  const previous = existing?.kind === 'file' ? existing.object : null;
  await adjustStats(
    env.DB,
    object.size - (previous ? previous.size : 0),
    previous ? 0 : 1,
  );
  return davResponse(previous ? 204 : 201, null);
}

// ---------------------------------------------------------------------------
// MOVE / DELETE / MKCOL
// ---------------------------------------------------------------------------

async function handleMove(env: Env, request: Request, key: string): Promise<Response> {
  if (key === '') return davResponse(403, '不能移动根目录');
  const destinationHeader = request.headers.get('destination');
  if (!destinationHeader) return davResponse(400, '缺少 Destination 头');
  let destPath: string;
  try {
    destPath = new URL(destinationHeader).pathname;
  } catch {
    return davResponse(400, 'Destination 不合法');
  }
  if (destPath !== DAV_PREFIX && !destPath.startsWith(`${DAV_PREFIX}/`)) {
    return davResponse(502, 'Destination 不在本服务器上');
  }
  const destKey = keyFromPath(destPath);
  if (destKey === '') return davResponse(403, '不能覆盖根目录');
  if (destKey === key) return davResponse(403, '源与目标相同');
  if (destKey.startsWith(`${key}/`)) return davResponse(403, '不能把文件夹移动到它自己里面');

  const source = await resolveResource(env.DRIVE, key);
  if (!source) return davResponse(404, '源不存在');
  const destExisting = await resolveResource(env.DRIVE, destKey);
  const overwrite = (request.headers.get('overwrite') ?? 'T').toUpperCase() !== 'F';
  if (destExisting && !overwrite) return davResponse(412, '目标已存在');
  if (destExisting) {
    // Overwritten entries go to the recycle bin, not permanent deletion.
    await moveToTrash(env, destExisting.kind === 'collection' ? `${destKey}/` : destKey);
  }
  await ensureParentPlaceholders(env.DRIVE, destKey);

  if (source.kind === 'file') {
    await copyObject(env.DRIVE, key, destKey);
  } else {
    const { objects } = await listAllObjects(env.DRIVE, `${key}/`);
    for (const obj of objects) {
      await copyObject(env.DRIVE, obj.key, destKey + obj.key.slice(key.length));
    }
  }
  return davResponse(destExisting ? 204 : 201, null);
}

async function handleDelete(env: Env, key: string): Promise<Response> {
  if (key === '') return davResponse(403, '不能删除根目录');
  const resource = await resolveResource(env.DRIVE, key);
  if (!resource) return davResponse(404, '未找到');
  await moveToTrash(env, resource.kind === 'collection' ? `${key}/` : key);
  return davResponse(204, null);
}

async function handleMkcol(env: Env, key: string): Promise<Response> {
  if (key === '') return davResponse(405, '根目录已存在');
  const existing = await resolveResource(env.DRIVE, key);
  if (existing) return davResponse(405, '已存在');
  await ensureParentPlaceholders(env.DRIVE, `${key}/placeholder`);
  await env.DRIVE.put(`${key}/`, new ArrayBuffer(0), {
    httpMetadata: { contentType: 'application/x-directory' },
  });
  return davResponse(201, null);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function handleWebDav(env: Env, request: Request): Promise<Response> {
  const origin = corsOrigin(request);
  // CORS preflight carries no credentials by design; answer it before auth
  // or browser clients (Obsidian) can never reach the real request.
  if (
    request.method === 'OPTIONS' &&
    origin &&
    request.headers.get('access-control-request-method')
  ) {
    return withCors(davResponse(204, null), origin);
  }
  return withCors(await handleWebDavAuthed(env, request), origin);
}

async function handleWebDavAuthed(env: Env, request: Request): Promise<Response> {
  const authFailure = await authenticate(env, request);
  if (authFailure) return authFailure;

  const url = new URL(request.url);
  let key: string;
  try {
    key = keyFromPath(url.pathname);
  } catch (err) {
    if (err instanceof HttpError) return davResponse(err.status, err.message);
    throw err;
  }

  switch (request.method) {
    case 'OPTIONS':
      return davResponse(200, null);
    case 'PROPFIND':
      return handlePropfind(env, request, key);
    case 'GET':
    case 'HEAD': {
      const resource = await resolveResource(env.DRIVE, key);
      if (!resource) return davResponse(404, '未找到');
      if (resource.kind === 'collection') return davResponse(405, '文件夹不支持直接下载');
      if (request.method === 'HEAD') {
        return davResponse(200, null, {
          'Content-Type': contentTypeFor(key, resource.object.httpMetadata?.contentType),
          'Content-Length': String(resource.object.size),
          'Last-Modified': resource.object.uploaded.toUTCString(),
          ETag: resource.object.httpEtag,
          'Accept-Ranges': 'bytes',
        });
      }
      const range = parseRange(request.headers.get('range'), resource.object.size);
      const response = await serveObject(env.DRIVE, key, range, 'attachment');
      if (!response) return davResponse(404, '未找到');
      const headers = new Headers(response.headers);
      headers.set('DAV', '1');
      return new Response(response.body, { status: response.status, headers });
    }
    case 'PUT':
      return handlePut(env, request, key);
    case 'DELETE':
      return handleDelete(env, key);
    case 'MKCOL':
      return handleMkcol(env, key);
    case 'MOVE':
      return handleMove(env, request, key);
    default:
      return davResponse(501, `不支持的方法：${request.method}`);
  }
}
