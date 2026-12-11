// 同源后端 API 封装。所有请求都带 cookie（登录态 / 分享验证态）。
import { uploadThumbnailFor } from './thumbnail';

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

export const getConfig = () => api<AppConfig>('/api/config');
export const login = (username: string, password: string, turnstileToken?: string) =>
  post<{ ok: boolean }>('/api/login', { username, password, ...(turnstileToken ? { turnstileToken } : {}) });
export const logout = () => post('/api/logout');
export const getMe = () => api<{ username: string }>('/api/me');

export const listFiles = (prefix: string) =>
  api<Listing>(`/api/files?prefix=${encodeURIComponent(prefix)}`);
export const searchFiles = (q: string) =>
  api<{ files: FileEntry[] }>(`/api/search?q=${encodeURIComponent(q)}`);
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

export const previewUrl = (key: string) => `/api/preview?key=${encodeURIComponent(key)}`;
export const thumbnailUrl = (key: string) => `/api/thumbnail?key=${encodeURIComponent(key)}`;
export const adminZipUrl = (prefix: string) => `/api/zip?prefix=${encodeURIComponent(prefix)}`;
export const downloadUrl = (key: string) => `/api/download?key=${encodeURIComponent(key)}`;

// ---- 访客 ----
export const guestInfo = (id: string) => api<GuestInfo>(`/s/${encodeURIComponent(id)}/info`);
export const guestVerify = (id: string, password: string) =>
  post(`/s/${encodeURIComponent(id)}/verify`, { password });
export const guestList = (id: string, prefix: string) =>
  api<Listing>(`/s/${encodeURIComponent(id)}/list?prefix=${encodeURIComponent(prefix)}`);
export const guestDownloadUrl = (id: string) => `/s/${encodeURIComponent(id)}/download`;
export const guestFileUrl = (id: string, path: string) =>
  `/s/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`;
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
    if (body.type) xhr.setRequestHeader('Content-Type', body.type);
    let lastLoaded = 0; let lastProgressAt = Date.now();
    const stallTimer = window.setInterval(() => {
      if (Date.now() - lastProgressAt > 20_000) { window.clearInterval(stallTimer); xhr.abort(); }
    }, 2000);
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
      reject(new Error(control.cancelled ? '已取消' : '上传假死超时，已中断重试'));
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
    let lastLoaded = 0; let lastProgressAt = Date.now();
    const stallTimer = window.setInterval(() => {
      if (Date.now() - lastProgressAt > 20_000) { window.clearInterval(stallTimer); xhr.abort(); }
    }, 2000);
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
      reject(new Error(control.cancelled ? '已取消' : '直传假死超时，已中断重试'));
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
interface ResumeState { uploadId: string; direct: boolean; parts: DonePart[]; nextPartNumber: number; updatedAt: number }
const resumeKey = (file: File, key: string) => `nidie-resume:${key}:${file.size}:${file.lastModified}`;
export function loadResume(file: File, key: string): ResumeState | null {
  try { const raw = localStorage.getItem(resumeKey(file, key)); if (!raw) return null;
    const s = JSON.parse(raw) as ResumeState;
    if (!s.uploadId || Date.now() - s.updatedAt > 20 * 3600_000) return null; return s;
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
 * cheap), upshift to 8/16MiB only when measured throughput proves the link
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
  const partSizeNow = () => {
    const elapsed = (Date.now() - startedAt) / 1000;
    const speed = elapsed > 3 ? completedBytes / elapsed : 0;
    if (speed > 3 * 1024 * 1024) return 16 * 1024 * 1024;
    if (speed > 1.5 * 1024 * 1024) return 8 * 1024 * 1024;
    return 5 * 1024 * 1024;
  };
  async function worker() {
    while (!failure && !control.cancelled) {
      const interval = intervals[0];
      if (!interval) return;
      const size = Math.min(partSizeNow(), interval.end - interval.start);
      // S3/R2: non-final parts must be >=5MiB; merge a tiny tail into this part.
      const remainingAfter = interval.end - (interval.start + size);
      const partSize = remainingAfter > 0 && remainingAfter < 5 * 1024 * 1024 ? size + remainingAfter : size;
      const offset = interval.start;
      interval.start += partSize;
      if (interval.start >= interval.end) intervals.shift();
      const partNumber = nextPartNumber++;
      const blob = file.slice(offset, offset + partSize);
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 5 && !control.cancelled && !failure; attempt++) {
        try {
          inFlight.set(partNumber, 0); report();
          const etag = await uploadPart(partNumber, blob, (loaded) => { inFlight.set(partNumber, loaded); report(); });
          if (!etag) throw new Error('分片未返回 ETag');
          inFlight.delete(partNumber);
          done.push({ partNumber, etag, offset, size: partSize });
          completedBytes += partSize;
          saveResume(file, key, { uploadId, direct, parts: done, nextPartNumber, updatedAt: Date.now() });
          report(); lastError = null; break;
        } catch (e) {
          inFlight.delete(partNumber); report();
          lastError = e instanceof Error ? e : new Error(String(e));
          if (lastError instanceof ApiError && lastError.status >= 400 && lastError.status < 500 && lastError.status !== 408 && lastError.status !== 429) break;
          if (attempt < 4) await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
        }
      }
      if (lastError && !control.cancelled) {
        if (!failure) failure = lastError;
        control.xhrs.forEach((x) => x.abort());
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(getPartConcurrency(), Math.max(1, intervals.length + 4)) }, worker));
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
    const parts = await runMultipartParts(file, key, control, uploadId, true, onProgress, async (partNumber, blob, onLoaded) => {
      // Signed on demand per attempt: no presigned-URL expiry mid-file.
      const signed = await post<{ enabled: boolean; url?: string }>(
        '/api/direct/multipart/part-url',
        { key, uploadId, partNumber },
      );
      if (!signed.enabled || !signed.url) throw new Error('直传未启用');
      const etag = await xhrPutDirect(signed.url, blob, control, onLoaded);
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
    const res = await fetch(
      `${base}/upload?filename=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      },
    );
    if (!res.ok) throw new ApiError(await parseError(res), res.status);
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
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(
            `${base}/multipart/part?key=${encodeURIComponent(created.key)}` +
              `&uploadId=${encodeURIComponent(created.uploadId)}&partNumber=${i + 1}`,
            { method: 'PUT', credentials: 'same-origin', body: blob },
          );
          if (!res.ok) throw new ApiError(await parseError(res), res.status);
          const data = (await res.json()) as { etag: string };
          parts.push({ partNumber: i + 1, etag: data.etag });
          lastError = null;
          break;
        } catch (e) {
          lastError = e instanceof Error ? e : new Error(String(e));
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
