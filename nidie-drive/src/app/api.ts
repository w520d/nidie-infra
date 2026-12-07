// 同源后端 API 封装。所有请求都带 cookie（登录态 / 分享验证态）。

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

// ---- 上传（XHR 拿进度） ----

export interface UploadControl {
  cancelled: boolean;
  xhrs: Set<XMLHttpRequest>;
  uploadId?: string;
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
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onLoaded(e.loaded);
    };
    xhr.onload = () => {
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
      control.xhrs.delete(xhr);
      reject(new Error('网络错误，上传失败'));
    };
    xhr.onabort = () => {
      control.xhrs.delete(xhr);
      reject(new Error('已取消'));
    };
    xhr.send(body);
  });
}

export const MULTIPART_THRESHOLD = 50 * 1024 * 1024;
const PART_SIZE = 32 * 1024 * 1024;
const PART_CONCURRENCY = 3;

export async function uploadFile(
  file: File,
  key: string,
  control: UploadControl,
  onProgress: (loaded: number) => void,
): Promise<void> {
  if (file.size < MULTIPART_THRESHOLD) {
    await xhrSend('POST', `/api/upload?key=${encodeURIComponent(key)}`, file, control, onProgress);
    return;
  }

  const created = await post<{ uploadId: string; key: string }>('/api/multipart/create', { key });
  control.uploadId = created.uploadId;
  if (control.cancelled) {
    await abortMultipart(key, created.uploadId).catch(() => undefined);
    throw new Error('已取消');
  }

  const partCount = Math.ceil(file.size / PART_SIZE);
  const partLoaded = new Array<number>(partCount).fill(0);
  const parts: { partNumber: number; etag: string }[] = [];
  let next = 0;
  let failure: Error | null = null;

  const report = () => onProgress(partLoaded.reduce((a, b) => a + b, 0));

  async function worker() {
    while (!failure && !control.cancelled) {
      const idx = next++;
      if (idx >= partCount) return;
      const partNumber = idx + 1;
      const blob = file.slice(idx * PART_SIZE, Math.min(file.size, (idx + 1) * PART_SIZE));
      try {
        const url =
          `/api/multipart/part?key=${encodeURIComponent(key)}` +
          `&uploadId=${encodeURIComponent(created.uploadId)}&partNumber=${partNumber}`;
        const res = await xhrSend('PUT', url, blob, control, (loaded) => {
          partLoaded[idx] = loaded;
          report();
        });
        parts.push({ partNumber, etag: String(res.etag ?? '') });
      } catch (e) {
        if (!failure) failure = e instanceof Error ? e : new Error(String(e));
        // 中止其他正在飞的分片
        control.xhrs.forEach((x) => x.abort());
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, partCount) }, worker));

  if (control.cancelled || failure) {
    await abortMultipart(key, created.uploadId).catch(() => undefined);
    throw failure ?? new Error('已取消');
  }

  parts.sort((a, b) => a.partNumber - b.partNumber);
  await post('/api/multipart/complete', { key, uploadId: created.uploadId, parts });
  onProgress(file.size);
}

export async function abortMultipart(key: string, uploadId: string): Promise<void> {
  await post('/api/multipart/abort', { key, uploadId });
}

export function cancelUpload(control: UploadControl): void {
  control.cancelled = true;
  control.xhrs.forEach((x) => x.abort());
  if (control.uploadId) {
    void abortMultipart(control.key, control.uploadId).catch(() => undefined);
  }
}
