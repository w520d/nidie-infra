// 同源后端 API 封装。所有请求都带 cookie（登录态 / 分享验证态）。
import { uploadThumbnailFor } from './thumbnail';
import { authHeaders, setSessionToken } from './authToken';

export interface AppConfig {
  turnstileEnabled: boolean;
  turnstileSiteKey?: string;
}

export interface FolderEntry {
  name: string;
  prefix: string;
}

export interface FileEntry {
  key: string;
  name: string;
  size: number;
  uploaded: string;
  contentType?: string;
}

export interface Listing {
  prefix: string;
  folders: FolderEntry[];
  files: FileEntry[];
}

export interface Stats {
  usedBytes: number;
  fileCount: number;
  trashBytes?: number;
  trashCount?: number;
  quotaBytes: number;
  warnBytes: number;
}

export interface TrashItem {
  id: string;
  originalKey: string;
  name: string;
  isFolder: boolean;
  size: number;
  fileCount: number;
  deletedAt: string;
  expiresAt: string;
}

export interface WebDavInfo {
  enabled: boolean;
  username: string | null;
  path: string;
}

export interface Share {
  id: string;
  key: string;
  isFolder: boolean;
  hasPassword: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  createdAt: string;
  revoked: boolean;
  path: string;
}

export interface ShareCreateResult {
  id: string;
  path: string;
  [k: string]: unknown;
}

export interface GuestInfo {
  id: string;
  kind?: 'file' | 'folder' | 'text';
  name: string;
  isFolder: boolean;
  size?: number;
  hasPassword: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  valid: boolean;
  reason?: string;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function parseError(res: Response): Promise<string> {
  try {
    const data = (await res.clone().json()) as { error?: string; message?: string };
    if (data.error) return data.error;
    if (data.message) return data.message;
  } catch {
    /* ignore */
  }
  try {
    const text = await res.text();
    if (text) return text.slice(0, 200);
  } catch {
    /* ignore */
  }
  return `请求失败（${res.status}）`;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...authHeaders(),
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) throw new ApiError(await parseError(res), res.status);
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

const post = <T,>(path: string, body?: unknown) =>
  api<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

// ---- First-second: preconnect to the R2 S3 endpoint ----
// Direct upload's first byte used to pay DNS+TCP+TLS to
// <account>.r2.cloudflarestorage.com cold, after the signing round trip.
// Warm that origin at bootstrap / upload start so the first XHR PUT
// starts sending immediately.
const preconnected = new Set<string>();
export function preconnectOrigin(urlOrOrigin: string): void {
  try {
    const origin = new URL(urlOrOrigin).origin;
    if (origin === window.location.origin || preconnected.has(origin)) return;
    preconnected.add(origin);
    for (const rel of ['preconnect', 'dns-prefetch'] as const) {
      const link = document.createElement('link');
      link.rel = rel;
      link.href = origin;
      if (rel === 'preconnect') link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
    }
  } catch { /* malformed URL: skip warming */ }
}

let warmPromise: Promise<void> | null = null;
/** Fire-and-forget: ask the Worker for the R2 endpoint origin and preconnect. */
export function warmUploadConnection(): void {
  if (warmPromise) return;
  warmPromise = api<{ enabled: boolean; endpoint?: string }>('/api/direct/status')
    .then((r) => { if (r.enabled && r.endpoint) preconnectOrigin(r.endpoint); })
    .catch(() => { warmPromise = null; });
}

export const getConfig = () => api<AppConfig>('/api/config');
export const login = async (username: string, password: string, turnstileToken?: string) => {
  const res = await post<{ ok: boolean; token?: string }>('/api/login', {
    username,
    password,
    ...(turnstileToken ? { turnstileToken } : {}),
  });
  if (res.token) setSessionToken(res.token);
  return res;
};
export const logout = async () => {
  try {
    return await post('/api/logout');
  } finally {
    setSessionToken(null);
    fileTokenCache.clear(); zipTokenCache.clear();
  }
};
export const getMe = () => api<{ username: string }>('/api/me');

// Short-lived (15min) HMAC file tokens for header-less <a>/<img> URLs,
// bound server-side to exact key/prefix + op. Prefetched with each
// listing so URL builders stay synchronous; cookie auth still works
// without them, they only cover cookie-dropping mobile browsers.
const fileTokenCache = new Map<string, { token: string; expiresAt: number }>();
const zipTokenCache = new Map<string, { token: string; expiresAt: number }>();
async function prefetchFileTokens(keys: string[], zipPrefixes: string[] = []): Promise<void> {
  const now = Date.now();
  const needKeys = keys.filter((k) => (fileTokenCache.get(k)?.expiresAt ?? 0) < now + 60_000);
  const needZip = zipPrefixes.filter((k) => (zipTokenCache.get(k)?.expiresAt ?? 0) < now + 60_000);
  if (!needKeys.length && !needZip.length) return;
  try {
    const r = await post<{ tokens: Record<string, string>; zipTokens: Record<string, string>; expiresIn: number }>(
      '/api/file-tokens', { keys: needKeys.slice(0, 1000), zipPrefixes: needZip });
    const exp = Date.now() + (r.expiresIn - 30) * 1000;
    for (const [k, v] of Object.entries(r.tokens ?? {})) fileTokenCache.set(k, { token: v, expiresAt: exp });
    for (const [k, v] of Object.entries(r.zipTokens ?? {})) zipTokenCache.set(k, { token: v, expiresAt: exp });
  } catch { /* cookie path still applies */ }
}
function withFileToken(url: string, key: string): string {
  const hit = fileTokenCache.get(key);
  if (!hit || hit.expiresAt < Date.now()) { void prefetchFileTokens([key]); return url; }
  return `${url}&ft=${encodeURIComponent(hit.token)}`;
}
export const listFiles = async (prefix: string): Promise<Listing> => {
  const data = await api<Listing>(`/api/files?prefix=${encodeURIComponent(prefix)}`);
  await prefetchFileTokens((data.files ?? []).map((f) => f.key), [data.prefix ?? prefix]);
  return data;
};
export const searchFiles = async (q: string): Promise<{ files: FileEntry[] }> => {
  const data = await api<{ files: FileEntry[] }>(`/api/search?q=${encodeURIComponent(q)}`);
  await prefetchFileTokens((data.files ?? []).map((f) => f.key));
  return data;
};
export const createFolder = (prefix: string) => post('/api/folders', { prefix });
export const renameEntry = (from: string, to: string) => post('/api/rename', { from, to });
export const moveEntry = (from: string, to: string) => post('/api/move', { from, to });
export const deleteEntries = (keys: string[]) => post('/api/delete', { keys });

export const getStats = () => api<Stats>('/api/stats');

export const listTrash = () => api<{ items: TrashItem[] }>('/api/trash');
export const restoreTrash = (id: string) =>
  post<{ ok: boolean; restoredKey: string; renamed: boolean }>('/api/trash/restore', { id });
export const deleteTrash = (id: string) => post('/api/trash/delete', { id });
export const emptyTrash = () => post<{ ok: boolean; purged: number }>('/api/trash/empty');

export const getWebDavInfo = () => api<WebDavInfo>('/api/webdav/info');
export const resetWebDavPassword = () =>
  post<{ ok: boolean; username: string; password: string }>('/api/webdav/reset-password');
export const recalibrateStats = () => post<Stats>('/api/stats/recalibrate');

export const createShare = (body: {
  key: string;
  isFolder: boolean;
  password?: string;
  expiresInDays: 1 | 7 | 30 | null;
  maxDownloads: number | null;
}) => post<ShareCreateResult>('/api/shares', body);
export const listShares = () => api<{ shares: Share[] }>('/api/shares');
export const deleteShare = (id: string) =>
  api(`/api/shares/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const previewUrl = (key: string) => withFileToken(`/api/preview?key=${encodeURIComponent(key)}`, key);
export const thumbnailUrl = (key: string) => withFileToken(`/api/thumbnail?key=${encodeURIComponent(key)}`, key);
export const adminZipUrl = (prefix: string) => {
  const hit = zipTokenCache.get(prefix);
  const url = `/api/zip?prefix=${encodeURIComponent(prefix)}`;
  if (!hit || hit.expiresAt < Date.now()) { void prefetchFileTokens([], [prefix]); return url; }
  return `${url}&ft=${encodeURIComponent(hit.token)}`;
};
export const downloadUrl = (key: string) => withFileToken(`/api/download?key=${encodeURIComponent(key)}`, key);

// ---- 访客 ----
export const guestInfo = (id: string) => api<GuestInfo>(`/s/${encodeURIComponent(id)}/info`);
export const guestVerify = (id: string, password: string) =>
  post(`/s/${encodeURIComponent(id)}/verify`, { password });
export const guestList = (id: string, prefix: string) =>
  api<Listing>(`/s/${encodeURIComponent(id)}/list?prefix=${encodeURIComponent(prefix)}`);
/** Attachment download: dl=1 keeps it cache-distinct from the inline preview
 *  (preview auto-loads on page open; sharing one cache key let browsers/CDN
 *  serve the inline response to the download click, navigating to the file
 *  instead of downloading it). */
export const guestDownloadUrl = (id: string) => `/s/${encodeURIComponent(id)}/download?dl=1`;
/** Inline preview (image/audio/video): preview=1 -> inline + Range, no download count. */
export const guestPreviewUrl = (id: string) => `/s/${encodeURIComponent(id)}/download?preview=1`;
export const guestFileUrl = (id: string, path: string) =>
  `/s/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}&dl=1`;
export const guestFilePreviewUrl = (id: string, path: string) =>
  `/s/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}&preview=1`;
export const guestZipUrl = (id: string, prefix = '') =>
  `/s/${encodeURIComponent(id)}/zip${prefix ? `?prefix=${encodeURIComponent(prefix)}` : ''}`;
export const guestThumbUrl = (id: string, path?: string) =>
  `/s/${encodeURIComponent(id)}/thumb${path ? `?path=${encodeURIComponent(path)}` : ''}`;

// ---- 上传（XHR 拿进度） ----

export interface UploadControl {
  cancelled: boolean;
  xhrs: Set<XMLHttpRequest>;
  uploadId?: string;
  /** True while the in-flight multipart session is a direct (presigned) one. */
  direct?: boolean;
  key: string;
}

export function newUploadControl(key: string): UploadControl {
  return { cancelled: false, xhrs: new Set(), key };
}

// Stall watchdog + fast reconnect (2026-12-11): a part with zero byte
// progress for 8s is dead (half-open TCP / dropped NAT) -- abort and
// reconnect immediately instead of waiting out the old 20s + 8s backoff.
export const STALL_TIMEOUT_MS = 8_000;
export class StallError extends Error {}
export function reconnectDelayMs(attempt: number, stalled: boolean): number {
  if (stalled) return 150;
  return Math.min(2_000, 200 * 2 ** attempt) + Math.floor(Math.random() * 150);
}
/** Sleep that wakes instantly when the browser regains connectivity. */
function sleepFast(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, ms);
    function done() { window.removeEventListener('online', done); window.clearTimeout(timer); resolve(); }
    window.addEventListener('online', done);
  });
}

function xhrSend(
  method: string,
  url: string,
  body: Blob,
  control: UploadControl,
  onLoaded: (loaded: number) => void,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    control.xhrs.add(xhr);
    xhr.open(method, url);
    xhr.withCredentials = true;
    for (const [name, value] of Object.entries(authHeaders())) xhr.setRequestHeader(name, value);
    if (body.type) xhr.setRequestHeader('Content-Type', body.type);
    let lastLoaded = 0; let lastProgressAt = Date.now(); let stalled = false;
    const stallTimer = window.setInterval(() => {
      if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS) {
        stalled = true; window.clearInterval(stallTimer); xhr.abort();
      }
    }, 1000);
    // First-second feedback: report 0 the moment the request starts so the
    // UI leaves "waiting" instantly instead of after the first progress
    // event (which browsers may delay until the first buffer flush).
    xhr.upload.onloadstart = () => onLoaded(0);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) { if (e.loaded > lastLoaded) { lastLoaded = e.loaded; lastProgressAt = Date.now(); } onLoaded(e.loaded); }
    };
    xhr.onload = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        onLoaded(body.size);
        resolve(data);
      } else {
        reject(new ApiError(String(data.error ?? data.message ?? `上传失败（${xhr.status}）`), xhr.status));
      }
    };
    xhr.onerror = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      reject(new Error('网络错误，上传失败'));
    };
    xhr.onabort = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      reject(control.cancelled ? new Error('已取消') : stalled ? new StallError('上传停滞，已中断快重连') : new Error('上传已中断'));
    };
    xhr.send(body);
  });
}

export const MULTIPART_THRESHOLD = 50 * 1024 * 1024;
// Adaptive part sizing lives in runMultipartParts (5MiB start).

/** Default part concurrency; adjustable 1-8 via localStorage
 *  (key "nidie-upload-concurrency") or setPartConcurrency(). */
export const DEFAULT_PART_CONCURRENCY = 5;
const CONCURRENCY_STORAGE_KEY = 'nidie-upload-concurrency';

export function getPartConcurrency(): number {
  try {
    const raw = Number(localStorage.getItem(CONCURRENCY_STORAGE_KEY));
    if (Number.isInteger(raw) && raw >= 1 && raw <= 6) return raw;
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_PART_CONCURRENCY;
}

export function setPartConcurrency(value: number): void {
  const clamped = Math.min(6, Math.max(1, Math.round(value) || DEFAULT_PART_CONCURRENCY));
  try {
    localStorage.setItem(CONCURRENCY_STORAGE_KEY, String(clamped));
  } catch {
    /* storage unavailable */
  }
}

/**
 * PUT a blob to a presigned R2 URL (cross-origin, no cookies). Resolves with
 * the response ETag header (null when the bucket CORS policy does not expose
 * it — the caller treats that as direct-upload failure and falls back).
 */
function xhrPutDirect(
  url: string,
  body: Blob,
  control: UploadControl,
  onLoaded: (loaded: number) => void,
  headers: Record<string, string> = {},
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    control.xhrs.add(xhr);
    xhr.open('PUT', url);
    xhr.withCredentials = false;
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }
    let lastLoaded = 0; let lastProgressAt = Date.now(); let stalled = false;
    const stallTimer = window.setInterval(() => {
      if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS) {
        stalled = true; window.clearInterval(stallTimer); xhr.abort();
      }
    }, 1000);
    // First-second feedback: report 0 the moment the request starts so the
    // UI leaves "waiting" instantly instead of after the first progress
    // event (which browsers may delay until the first buffer flush).
    xhr.upload.onloadstart = () => onLoaded(0);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) { if (e.loaded > lastLoaded) { lastLoaded = e.loaded; lastProgressAt = Date.now(); } onLoaded(e.loaded); }
    };
    xhr.onload = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      if (xhr.status >= 200 && xhr.status < 300) {
        onLoaded(body.size);
        resolve(xhr.getResponseHeader('ETag'));
      } else {
        const code = /<Code>([^<]*)<\/Code>/.exec(xhr.responseText || '')?.[1];
        reject(new ApiError(`直传失败（${xhr.status}${code ? ` ${code}` : ''}）`, xhr.status));
      }
    };
    xhr.onerror = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      // Includes CORS preflight/response failures (e.g. bucket CORS missing).
      reject(new Error('直传网络错误（可能是桶 CORS 未配置）'));
    };
    xhr.onabort = () => {
      window.clearInterval(stallTimer);
      control.xhrs.delete(xhr);
      reject(control.cancelled ? new Error('已取消') : stalled ? new StallError('直传停滞，已中断快重连') : new Error('直传已中断'));
    };
    xhr.send(body);
  });
}

type PartUploader = (
  partNumber: number,
  blob: Blob,
  onLoaded: (loaded: number) => void,
) => Promise<string>;

/**
 * Shared multipart engine for relay and direct uploads: bounded concurrency,
 * per-part retry (fresh attempt resets that part's progress), aggregate
 * byte progress. Throws on cancel or after a part exhausts its retries.
 */
interface DonePart { partNumber: number; etag: string; offset: number; size: number }
interface ResumeState { schemaVersion: 2; uploadId: string; direct: boolean; partSize: number; parts: DonePart[]; nextPartNumber: number; updatedAt: number }
const resumeKey = (file: File, key: string) => `nidie-resume:${key}:${file.size}:${file.lastModified}`;
const RESUME_PART_SIZE = 8 * 1024 * 1024;
export function loadResume(file: File, key: string): ResumeState | null {
  try { const raw = localStorage.getItem(resumeKey(file, key)); if (!raw) return null;
    const s = JSON.parse(raw) as ResumeState;
    // Sprint1 P0: pre-v2 records may hold mixed adaptive part sizes
    // (5/8/16MiB) that R2 complete() rejects with 10048. Drop them
    // silently and restart at fixed 8MiB instead of failing the merge.
    const mixed = !Array.isArray(s.parts) || s.parts.some((d) =>
      d.size !== RESUME_PART_SIZE && d.offset + d.size !== file.size);
    if (s.schemaVersion !== 2 || s.partSize !== RESUME_PART_SIZE || mixed ||
        !s.uploadId || Date.now() - s.updatedAt > 20 * 3600_000) {
      localStorage.removeItem(resumeKey(file, key));
      return null;
    }
    return s;
  } catch { return null; }
}
function saveResume(file: File, key: string, s: ResumeState): void {
  try { localStorage.setItem(resumeKey(file, key), JSON.stringify({ ...s, updatedAt: Date.now() })); } catch { /* ignore */ }
}
export function clearResume(file: File, key: string): void {
  try { localStorage.removeItem(resumeKey(file, key)); } catch { /* ignore */ }
}

/**
 * Adaptive multipart engine: 5MiB parts to start (weak-link retransmit is
 * cheap), upshift to 8MiB only when measured throughput proves the link
 * fast. Concurrency default 5 (HTTP/2 head-of-line), per-part 5 retries
 * with exponential backoff, completed parts persisted for resume.
 */
async function runMultipartParts(
  file: File,
  key: string,
  control: UploadControl,
  uploadId: string,
  direct: boolean,
  onProgress: (loaded: number) => void,
  uploadPart: PartUploader,
): Promise<{ partNumber: number; etag: string }[]> {
  const prior = loadResume(file, key);
  const done: DonePart[] = prior && prior.uploadId === uploadId && prior.direct === direct ? [...prior.parts] : [];
  let nextPartNumber = done.length ? Math.max(...done.map((d) => d.partNumber)) + 1 : 1;
  // Remaining byte intervals = complement of completed parts.
  const intervals: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const d of [...done].sort((a, b) => a.offset - b.offset)) {
    if (d.offset > cursor) intervals.push({ start: cursor, end: d.offset });
    cursor = Math.max(cursor, d.offset + d.size);
  }
  if (cursor < file.size) intervals.push({ start: cursor, end: file.size });
  const inFlight = new Map<number, number>();
  const startedAt = Date.now();
  let completedBytes = done.reduce((a, d) => a + d.size, 0);
  const report = () => onProgress(completedBytes + [...inFlight.values()].reduce((a, b) => a + b, 0));
  report();
  let failure: Error | null = null;
  // FIXED 8MiB parts (Gemini lock, 2026-12-11). R2 requires all
  // non-trailing parts to have the SAME length (error 10048) — the old
  // adaptive 5->8/16MiB upshift made complete() fail whenever speed
  // crossed a threshold mid-file, and 16MiB+merged-tail 413'd the relay.
  // On resume, keep the size the existing parts already used.
  const fixedPartSize = RESUME_PART_SIZE;
  const partSizeNow = () => fixedPartSize;
  // Adaptive concurrency (AIMD): start at 3, +1 per 2 clean parts up to
  // the configured max; stall halves the limit, other retryable errors
  // step it down. Weak links stop thrashing, fast links ramp to max.
  const maxConcurrency = getPartConcurrency();
  let concurrencyLimit = Math.min(3, maxConcurrency);
  let activeParts = 0;
  let successStreak = 0;
  async function worker() {
    while (!failure && !control.cancelled) {
      if (!intervals.length) return;
      if (activeParts >= concurrencyLimit) { await sleepFast(150); continue; }
      const interval = intervals[0];
      if (!interval) return;
      activeParts++;
      const size = Math.min(partSizeNow(), interval.end - interval.start);
      // S3/R2: non-final parts must be >=5MiB; merge a tiny tail into this
      // part — but never past the relay's 16MiB part cap (16MiB + tiny tail
      // used to 413 as 分片过大 on fast links, e.g. a 110MB file). When the
      // merge would overflow, shrink this part so the tail is exactly 5MiB.
      const remainingAfter = interval.end - (interval.start + size);
      const partSize =
        remainingAfter > 0 && remainingAfter < 5 * 1024 * 1024 ? size + remainingAfter : size;
      const offset = interval.start;
      interval.start += partSize;
      if (interval.start >= interval.end) intervals.shift();
      const partNumber = nextPartNumber++;
      const blob = file.slice(offset, offset + partSize);
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 8 && !control.cancelled && !failure; attempt++) {
        try {
          inFlight.set(partNumber, 0); report();
          const etag = await uploadPart(partNumber, blob, (loaded) => { inFlight.set(partNumber, loaded); report(); });
          if (!etag) throw new Error('分片未返回 ETag');
          inFlight.delete(partNumber);
          done.push({ partNumber, etag, offset, size: partSize });
          completedBytes += partSize;
          saveResume(file, key, { schemaVersion: 2, uploadId, direct, partSize: RESUME_PART_SIZE, parts: done, nextPartNumber, updatedAt: Date.now() });
          report(); lastError = null;
          if (++successStreak >= 2 && concurrencyLimit < maxConcurrency) {
            concurrencyLimit++; successStreak = 0;
          }
          break;
        } catch (e) {
          inFlight.delete(partNumber); report();
          lastError = e instanceof Error ? e : new Error(String(e));
          if (lastError instanceof ApiError && lastError.status >= 400 && lastError.status < 500 && lastError.status !== 408 && lastError.status !== 429) break;
          successStreak = 0;
          concurrencyLimit = lastError instanceof StallError
            ? Math.max(1, Math.ceil(concurrencyLimit / 2))
            : Math.max(1, concurrencyLimit - 1);
          if (attempt < 7) await sleepFast(reconnectDelayMs(attempt, lastError instanceof StallError));
        }
      }
      activeParts--;
      if (lastError && !control.cancelled) {
        if (!failure) failure = lastError;
        control.xhrs.forEach((x) => x.abort());
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, Math.max(1, intervals.length + 4)) }, worker));
  if (control.cancelled) throw new Error('已取消');
  if (failure) throw failure;
  return done.sort((a, b) => a.partNumber - b.partNumber).map(({ partNumber, etag }) => ({ partNumber, etag }));
}

/**
 * Try presigned direct upload. Returns false when the server has no R2
 * token configured (relay path, unchanged behavior). Throws on direct
 * failure after aborting the direct session; the caller then re-uploads via
 * relay so a CORS/token problem never loses the file.
 */
async function tryDirectUpload(
  file: File,
  key: string,
  control: UploadControl,
  onProgress: (loaded: number) => void,
): Promise<boolean> {
  if (file.size < MULTIPART_THRESHOLD) {
    const signed = await post<{
      enabled: boolean;
      url?: string;
      headers?: Record<string, string>;
      finalizeToken?: string;
    }>('/api/direct/put-url', {
      key,
      size: file.size,
      ...(file.type ? { contentType: file.type } : {}),
    });
    if (!signed.enabled || !signed.url || !signed.finalizeToken) return false;
    preconnectOrigin(signed.url);
    await xhrPutDirect(signed.url, file, control, onProgress, signed.headers ?? {});
    await post('/api/direct/finalize', { finalizeToken: signed.finalizeToken });
    onProgress(file.size);
    return true;
  }

  const priorDirect = loadResume(file, key);
  const created = priorDirect?.direct
    ? { enabled: true, uploadId: priorDirect.uploadId }
    : await post<{ enabled: boolean; uploadId?: string }>(
        '/api/direct/multipart/create',
        { key, size: file.size, ...(file.type ? { contentType: file.type } : {}) },
      );
  if (!created.enabled || !created.uploadId) return false;
  const uploadId = created.uploadId;
  control.uploadId = uploadId;
  control.direct = true;
  try {
    if (control.cancelled) throw new Error('已取消');
    // Pre-sign the first concurrency wave in parallel: previously each
    // worker serialized sign-RTT -> TLS -> first byte, so the first second
    // showed no progress. Later parts still sign on demand (no expiry).
    const signPart = async (partNumber: number): Promise<string> => {
      const signed = await post<{ enabled: boolean; url?: string }>(
        '/api/direct/multipart/part-url',
        { key, uploadId, partNumber },
      );
      if (!signed.enabled || !signed.url) throw new Error('直传未启用');
      preconnectOrigin(signed.url);
      return signed.url;
    };
    const priorParts = loadResume(file, key)?.parts ?? [];
    const firstPart = priorParts.length ? Math.max(...priorParts.map((d) => d.partNumber)) + 1 : 1;
    const wave = Math.min(getPartConcurrency(), Math.max(1, Math.ceil(file.size / (8 * 1024 * 1024))));
    const presigned = new Map<number, Promise<string>>();
    for (let i = 0; i < wave; i++) {
      const pn = firstPart + i;
      presigned.set(pn, signPart(pn).catch((e) => { presigned.delete(pn); throw e; }));
    }
    const parts = await runMultipartParts(file, key, control, uploadId, true, onProgress, async (partNumber, blob, onLoaded) => {
      const url = await (presigned.get(partNumber) ?? signPart(partNumber));
      presigned.delete(partNumber);
      const etag = await xhrPutDirect(url, blob, control, onLoaded);
      if (!etag) {
        throw new Error('直传未返回 ETag（桶 CORS 未暴露 ETag）');
      }
      return etag;
    });
    await post('/api/direct/multipart/complete', { key, uploadId, parts });
    onProgress(file.size);
    return true;
  } catch (e) {
    // Keep session + resume state for breakpoint resume; lifecycle reaps orphans.
    if (control.cancelled) { clearResume(file, key); await abortDirectMultipart(key, uploadId).catch(() => undefined); }
    throw e;
  } finally {
    if (control.uploadId === uploadId) {
      control.uploadId = undefined;
      control.direct = false;
    }
  }
}

/** Original Worker-relay upload; also the fallback when direct fails. */
async function relayUpload(
  file: File,
  key: string,
  control: UploadControl,
  onProgress: (loaded: number) => void,
): Promise<void> {
  if (file.size < MULTIPART_THRESHOLD) {
    await xhrSend('POST', `/api/upload?key=${encodeURIComponent(key)}`, file, control, onProgress);
    return;
  }

  const priorRelay = loadResume(file, key);
  const created = priorRelay && !priorRelay.direct
    ? { uploadId: priorRelay.uploadId, key }
    : await post<{ uploadId: string; key: string }>('/api/multipart/create', { key, size: file.size });
  control.uploadId = created.uploadId;
  control.direct = false;
  try {
    if (control.cancelled) throw new Error('已取消');
    const parts = await runMultipartParts(file, key, control, created.uploadId, false, onProgress, async (partNumber, blob, onLoaded) => {
      const url =
        `/api/multipart/part?key=${encodeURIComponent(key)}` +
        `&uploadId=${encodeURIComponent(created.uploadId)}&partNumber=${partNumber}`;
      const res = await xhrSend('PUT', url, blob, control, onLoaded);
      return String(res.etag ?? '');
    });
    await post('/api/multipart/complete', { key, uploadId: created.uploadId, parts });
    onProgress(file.size);
  } catch (e) {
    if (control.cancelled) { clearResume(file, key); await abortMultipart(key, created.uploadId).catch(() => undefined); }
    throw e;
  } finally {
    if (control.uploadId === created.uploadId) control.uploadId = undefined;
  }
}

export function getUploadMode(): 'direct' | 'proxy' {
  try { return localStorage.getItem('nidie-upload-mode') === 'proxy' ? 'proxy' : 'direct'; } catch { return 'direct'; }
}
export async function directDownloadUrl(key: string): Promise<string | null> {
  try {
    const r = await post<{ enabled: boolean; url?: string }>('/api/direct/download-url', { key });
    return r.enabled && r.url ? r.url : null;
  } catch { return null; }
}
export async function uploadFile(
  file: File,
  key: string,
  control: UploadControl,
  onProgress: (loaded: number) => void,
): Promise<void> {
  onProgress(0); // instant UI feedback, before any signing round trip
  warmUploadConnection();
  let directDone = false;
  try {
    directDone = getUploadMode() === 'proxy' ? false : await tryDirectUpload(file, key, control, onProgress);
  } catch (e) {
    if (control.cancelled) throw e instanceof Error ? e : new Error('已取消');
    // Direct failed (CORS, token, network): fall back to relay from scratch
    // rather than losing the upload. Progress restarts for the relay pass.
    onProgress(0);
  }
  if (!directDone) {
    await relayUpload(file, key, control, onProgress);
  }
  clearResume(file, key);
  void uploadThumbnailFor(file, key);
}

export async function abortMultipart(key: string, uploadId: string): Promise<void> {
  await post('/api/multipart/abort', { key, uploadId });
}

export async function abortDirectMultipart(key: string, uploadId: string): Promise<void> {
  await post('/api/direct/multipart/abort', { key, uploadId });
}

export function cancelUpload(control: UploadControl): void {
  control.cancelled = true;
  control.xhrs.forEach((x) => x.abort());
  if (control.uploadId) {
    const abort = control.direct ? abortDirectMultipart : abortMultipart;
    void abort(control.key, control.uploadId).catch(() => undefined);
  }
}

// ---- 快传 / PAT / 取件码 (Milestone 2) ----

export interface QuickResult {
  id: string;
  url: string;
  path: string;
  pickup_code: string;
  expires_at: number;
  expiresAt: string;
  kind: 'file' | 'text';
  filename?: string;
  size?: number;
  key?: string;
}

export interface QuickOptions {
  ttlHours?: number;
  maxDownloads?: number | null;
  burn?: boolean;
  password?: string;
}

export const quickUploadText = (text: string, opts: QuickOptions = {}) =>
  post<QuickResult>('/api/quick/upload', {
    text,
    ttl_hours: opts.ttlHours ?? 48,
    ...(opts.burn ? { burn: true } : opts.maxDownloads ? { max_downloads: opts.maxDownloads } : {}),
    ...(opts.password ? { password: opts.password } : {}),
  });

/** Small files stream raw to /api/quick/upload; large files go multipart
 *  into quick/ first, then register as a quick share. */
export async function quickUploadFile(
  file: File,
  opts: QuickOptions = {},
  onProgress?: (loaded: number) => void,
): Promise<QuickResult> {
  if (file.size <= MULTIPART_THRESHOLD) {
    const params = new URLSearchParams({
      filename: file.name,
      ttl_hours: String(opts.ttlHours ?? 48),
    });
    if (opts.burn) params.set('burn', '1');
    else if (opts.maxDownloads) params.set('max_downloads', String(opts.maxDownloads));
    if (opts.password) params.set('password', opts.password);
    const control = newUploadControl('');
    const data = await xhrSend(
      'POST',
      `/api/quick/upload?${params.toString()}`,
      file,
      control,
      onProgress ?? (() => undefined),
    );
    const result = data as unknown as QuickResult;
    if (result.key) void uploadThumbnailFor(file, result.key);
    return result;
  }
  const now = new Date();
  const stamp =
    `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}` +
    `${String(now.getUTCDate()).padStart(2, '0')}`;
  const rand = Math.random().toString(36).slice(2, 10);
  const key = `quick/${stamp}/${rand}/${file.name}`;
  const control = newUploadControl(key);
  await uploadFile(file, key, control, onProgress ?? (() => undefined));
  return post<QuickResult>('/api/quick/register', {
    key,
    filename: file.name,
    ttl_hours: opts.ttlHours ?? 48,
    ...(opts.burn ? { burn: true } : opts.maxDownloads ? { max_downloads: opts.maxDownloads } : {}),
    ...(opts.password ? { password: opts.password } : {}),
  });
}

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export const listTokens = () => api<{ tokens: ApiToken[] }>('/api/tokens');
export const createToken = (body: { name: string; scopes: string[]; expiresInDays?: number | null }) =>
  post<ApiToken & { token: string }>('/api/tokens', body);
export const deleteToken = (id: string) =>
  api(`/api/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });

export interface PickupInfo {
  id: string;
  kind: 'file' | 'folder' | 'text';
  name: string;
  size: number;
  hasPassword: boolean;
  path: string;
  expiresAt: string;
}

export const pickupLookup = (code: string) =>
  api<PickupInfo>(`/api/pickup/${encodeURIComponent(code)}`);

/** Read (and clear) files/text stashed by the service worker share target. */
export async function takeSharedPayload(): Promise<{ files: File[]; text: string } | null> {
  if (!('indexedDB' in window)) return null;
  return new Promise((resolve) => {
    const open = indexedDB.open('nidie-share', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('pending');
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('pending', 'readwrite');
      const store = tx.objectStore('pending');
      const get = store.get('share');
      get.onsuccess = () => {
        const value = get.result as { files?: File[]; text?: string } | undefined;
        store.delete('share');
        tx.oncomplete = () =>
          resolve(value ? { files: value.files ?? [], text: value.text ?? '' } : null);
      };
      get.onerror = () => resolve(null);
    };
  });
}

// ---- 收集箱 / Drop (Milestone 4) ----

export interface Inbox {
  slug: string;
  title: string;
  path: string;
  hasPassword: boolean;
  maxFileSize: number;
  maxTotalSize: number | null;
  uploadedBytes: number;
  uploadedCount: number;
  hasWebhook: boolean;
  expiresAt: string;
  isActive: boolean;
  createdAt: string;
}

export const listInboxes = () => api<{ inboxes: Inbox[] }>('/api/inboxes');
export const createInbox = (body: {
  title: string;
  slug?: string;
  password?: string;
  expiresInDays?: number;
  maxFileSize?: number;
  maxTotalSize?: number | null;
  notifyWebhook?: string;
}) => post<Inbox>('/api/inboxes', body);
export const disableInbox = (slug: string) =>
  post(`/api/inboxes/${encodeURIComponent(slug)}/disable`);
export const enableInbox = (slug: string) =>
  post(`/api/inboxes/${encodeURIComponent(slug)}/enable`);
export const deleteInbox = (slug: string) =>
  api(`/api/inboxes/${encodeURIComponent(slug)}`, { method: 'DELETE' });

export interface DropInfo {
  slug: string;
  title: string;
  hasPassword: boolean;
  maxFileSize: number;
  maxTotalSize: number | null;
  expiresAt: string;
  valid: boolean;
  reason?: string;
}

export const dropInfo = (slug: string) =>
  api<DropInfo>(`/drop/${encodeURIComponent(slug)}/info`);
export const dropVerify = (slug: string, password: string) =>
  post(`/drop/${encodeURIComponent(slug)}/verify`, { password });

const DROP_PART_SIZE = 16 * 1024 * 1024;

/**
 * Drop upload: small files single-shot raw, large files 16MB multipart
 * with per-part retry (resume within the session). Progress via callback.
 */
export async function dropUploadFile(
  slug: string,
  file: File,
  onProgress: (loaded: number) => void,
): Promise<void> {
  const base = `/drop/${encodeURIComponent(slug)}`;
  if (file.size <= MULTIPART_THRESHOLD) {
    // XHR (not fetch) so the first second shows real upload progress.
    onProgress(0);
    await xhrSend('POST', `${base}/upload?filename=${encodeURIComponent(file.name)}`,
      file, newUploadControl(''), onProgress);
    onProgress(file.size);
    return;
  }
  const created = await post<{ uploadId: string; key: string }>(
    `${base}/multipart/create`,
    { filename: file.name, size: file.size, contentType: file.type },
  );
  const parts: { partNumber: number; etag: string }[] = [];
  const partCount = Math.ceil(file.size / DROP_PART_SIZE);
  try {
    for (let i = 0; i < partCount; i++) {
      const blob = file.slice(i * DROP_PART_SIZE, Math.min(file.size, (i + 1) * DROP_PART_SIZE));
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const baseLoaded = i * DROP_PART_SIZE;
          const data = await xhrSend('PUT',
            `${base}/multipart/part?key=${encodeURIComponent(created.key)}` +
              `&uploadId=${encodeURIComponent(created.uploadId)}&partNumber=${i + 1}`,
            blob, newUploadControl(''), (loaded) => onProgress(baseLoaded + loaded));
          parts.push({ partNumber: i + 1, etag: String(data.etag ?? '') });
          lastError = null;
          break;
        } catch (e) {
          lastError = e instanceof Error ? e : new Error(String(e));
          if (attempt < 4) await sleepFast(reconnectDelayMs(attempt, lastError instanceof StallError));
        }
      }
      if (lastError) throw lastError;
      onProgress(Math.min(file.size, (i + 1) * DROP_PART_SIZE));
    }
    await post(`${base}/multipart/complete`, {
      key: created.key,
      uploadId: created.uploadId,
      parts,
    });
  } catch (e) {
    await post(`${base}/multipart/abort`, {
      key: created.key,
      uploadId: created.uploadId,
    }).catch(() => undefined);
    throw e;
  }
}
