import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Download,
  Eye,
  FolderInput,
  FolderPlus,
  HardDrive,
  Home,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  LogOut,
  Moon,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Share2,
  Sun,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import {
  ApiError,
  adminZipUrl,
  cancelUpload,
  downloadUrl,
  getConfig,
  getMe,
  getStats,
  listFiles,
  login,
  logout,
  newUploadControl,
  previewUrl,
  recalibrateStats,
  quickUploadFile,
  quickUploadText,
  searchFiles,
  takeSharedPayload,
  thumbnailUrl,
  uploadFile,
  warmUploadConnection,
  type AppConfig,
  type FileEntry,
  type QuickResult,
  type Stats,
  type UploadControl,
} from './api';
import { EntryIcon, entryToFile, fileToEntry, folderToEntry, type Entry } from './components';
// Heavy non-first-screen modules are code-split (qrcode lives in Quick).
const lazyNamed = <K extends string>(loader: () => Promise<Record<K, React.ComponentType<any>>>, name: K) =>
  lazy(async () => ({ default: (await loader())[name] }));
const DeleteModal = lazyNamed(() => import('./Modals'), 'DeleteModal');
const MoveModal = lazyNamed(() => import('./Modals'), 'MoveModal');
const NewFolderModal = lazyNamed(() => import('./Modals'), 'NewFolderModal');
const PreviewModal = lazyNamed(() => import('./Modals'), 'PreviewModal');
const RenameModal = lazyNamed(() => import('./Modals'), 'RenameModal');
const SettingsModal = lazyNamed(() => import('./Modals'), 'SettingsModal');
const ShareDrawer = lazyNamed(() => import('./Modals'), 'ShareDrawer');
const ShareModal = lazyNamed(() => import('./Modals'), 'ShareModal');
const TrashDrawer = lazyNamed(() => import('./Modals'), 'TrashDrawer');
const Guest = lazy(() => import('./Guest'));
const PickupPage = lazyNamed(() => import('./Guest'), 'PickupPage');
const PickupBox = lazyNamed(() => import('./Quick'), 'PickupBox');
const QuickResultModal = lazyNamed(() => import('./Quick'), 'QuickResultModal');
const QuickUploadModal = lazyNamed(() => import('./Quick'), 'QuickUploadModal');
import { useTheme } from './theme';
import { fileKind, formatBytes, formatDate } from './utils';
const DropPage = lazy(() => import('./Drop'));

declare global {
  interface Window {
    turnstile?: {
      render: (
        el: HTMLElement,
        opts: {
          sitekey: string;
          callback: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
          theme?: string;
        },
      ) => string;
      reset: (id?: string) => void;
      remove: (id: string) => void;
    };
  }
}

export default function App() {
  const pickupMatch = window.location.pathname.match(/^\/s\/code\/(\d{6})\/?$/);
  if (pickupMatch) return <Suspense fallback={null}><PickupPage code={pickupMatch[1]} /></Suspense>;
  const guestMatch = window.location.pathname.match(/^\/s\/([^/]+)\/?$/);
  if (guestMatch) return <Suspense fallback={null}><Guest id={decodeURIComponent(guestMatch[1])} /></Suspense>;
  const dropMatch = window.location.pathname.match(/^\/drop\/([^/]+)\/?$/);
  if (dropMatch) return <Suspense fallback={null}><DropPage slug={decodeURIComponent(dropMatch[1])} /></Suspense>;
  return <Admin />;
}

/** Grid thumbnail: prefers .thumbs/, falls back to original, then icon. */
function GridThumb({ entry }: { entry: Entry }) {
  const [stage, setStage] = useState<'thumb' | 'orig' | 'icon'>('thumb');
  if (entry.isFolder || fileKind(entry.name, entry.contentType) !== 'image' || stage === 'icon') {
    return <EntryIcon entry={entry} size={44} />;
  }
  return (
    <img
      className="grid-thumb"
      src={stage === 'thumb' ? thumbnailUrl(entry.key) : previewUrl(entry.key)}
      alt=""
      loading="lazy"
      onError={() => setStage(stage === 'thumb' ? 'orig' : 'icon')}
    />
  );
}

/* ---------------- 登录 ---------------- */

let turnstileScriptPromise: Promise<void> | null = null;
function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (!turnstileScriptPromise) {
    turnstileScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('验证组件加载失败'));
      document.head.appendChild(script);
    });
  }
  return turnstileScriptPromise;
}

function LoginPage({ config, onLoggedIn }: { config: AppConfig; onLoggedIn: (username: string) => void }) {
  const { theme, toggle } = useTheme();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const widgetRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);

  const turnstileOn = config.turnstileEnabled && !!config.turnstileSiteKey;

  useEffect(() => {
    if (!turnstileOn || !widgetRef.current) return;
    let alive = true;
    loadTurnstileScript()
      .then(() => {
        if (!alive || !widgetRef.current || !window.turnstile || widgetIdRef.current) return;
        widgetIdRef.current = window.turnstile.render(widgetRef.current, {
          sitekey: config.turnstileSiteKey as string,
          callback: (t) => setToken(t),
          'expired-callback': () => setToken(null),
          'error-callback': () => setToken(null),
          theme: theme === 'dark' ? 'dark' : 'light',
        });
      })
      .catch(() => setError('人机验证组件加载失败，请刷新重试'));
    return () => {
      alive = false;
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
    // theme 只用于首次渲染
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnstileOn, config.turnstileSiteKey]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password.trim(), token ?? undefined);
      // Verify the session actually stuck: cookie first, Bearer-token
      // fallback for mobile browsers that drop cookies.
      try {
        await getMe();
      } catch {
        throw new Error('登录成功但浏览器未保存登录状态，请允许 Cookie/本地存储后重试，或用系统浏览器打开');
      }
      onLoggedIn(username.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
      setToken(null);
      if (widgetIdRef.current && window.turnstile) window.turnstile.reset(widgetIdRef.current);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="guest-page">
      <button className="icon-btn guest-theme" onClick={toggle} aria-label="切换深色/浅色" title="切换主题">
        {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
      </button>
      <form className="guest-card login-card" onSubmit={onSubmit}>
        <div className="brand guest-brand">
          <span className="brand-mark"><HardDrive size={20} /></span>
          <span>Nidie Drive</span>
        </div>
        <label className="field">
          <span>用户名</span>
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            placeholder="用户名"
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="密码"
          />
        </label>
        {turnstileOn && <div ref={widgetRef} className="turnstile-box" />}
        {error && <p className="form-error">{error}</p>}
        <button
          className="btn btn-primary btn-block"
          type="submit"
          disabled={busy || !username.trim() || !password || (turnstileOn && !token)}
        >
          {busy && <Loader2 className="spin" size={16} />}
          登录
        </button>
      </form>
      <div className="guest-card pickup-card">
        <p className="muted small-text">有 6 位取件码？免登录直接取件</p>
        <Suspense fallback={null}><PickupBox /></Suspense>
      </div>
    </div>
  );
}

/* ---------------- 上传队列 ---------------- */

interface UploadItem {
  id: number;
  name: string;
  key: string;
  size: number;
  loaded: number;
  speed: number;
  status: 'waiting' | 'uploading' | 'done' | 'error' | 'cancelled';
  error?: string;
}

interface PendingFile {
  file: File;
  relativePath: string;
}

let uploadSeq = 0;

/* ---------------- 管理端 ---------------- */

type ModalState =
  | { kind: 'newFolder' }
  | { kind: 'rename'; entry: Entry }
  | { kind: 'move'; entries: Entry[] }
  | { kind: 'delete'; entries: Entry[] }
  | { kind: 'share'; entry: Entry }
  | { kind: 'preview'; file: FileEntry }
  | null;

type SortField = 'name' | 'size' | 'time';

function Admin() {
  const { theme, toggle } = useTheme();
  const [auth, setAuth] = useState<'loading' | 'in' | 'out'>('loading');
  const [username, setUsername] = useState('');
  const [config, setConfig] = useState<AppConfig>({ turnstileEnabled: false });

  const [prefix, setPrefix] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [calibrating, setCalibrating] = useState(false);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<FileEntry[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [view, setView] = useState<'list' | 'grid'>(() =>
    localStorage.getItem('nidie-drive-view') === 'grid' ? 'grid' : 'list',
  );
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortAsc, setSortAsc] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<ModalState>(null);
  const [sharesOpen, setSharesOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickResults, setQuickResults] = useState<QuickResult[] | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [uploadPanelOpen, setUploadPanelOpen] = useState(true);
  const controlsRef = useRef(new Map<number, UploadControl>());
  const filesRef = useRef(new Map<number, File>());
  const queueRef = useRef<number[]>([]);
  const runningRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const toastTimerRef = useRef<number | undefined>(undefined);

  const notify = useCallback((message: string) => {
    setToast(message);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const loadStats = useCallback(async () => {
    try {
      setStats(await getStats());
    } catch {
      /* 统计失败不打断主流程 */
    }
  }, []);

  const loadList = useCallback(async (p: string) => {
    setLoading(true);
    setListError(null);
    try {
      const data = await listFiles(p);
      setEntries([
        ...(data.folders ?? []).map(folderToEntry),
        ...(data.files ?? []).map(fileToEntry),
      ]);
      setPrefix(data.prefix ?? p);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        // Confirm session really gone before kicking to login (mobile
        // cookie write/read race right after login caused bounce-back).
        try {
          await getMe();
          const data = await listFiles(p);
          setEntries([
            ...(data.folders ?? []).map(folderToEntry),
            ...(data.files ?? []).map(fileToEntry),
          ]);
          setPrefix(data.prefix ?? p);
          return;
        } catch {
          setAuth('out');
          return;
        }
      }
      setListError(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const prefixRef = useRef(prefix);
  prefixRef.current = prefix;
  const refresh = useCallback(() => {
    void loadList(prefixRef.current);
    void loadStats();
  }, [loadList, loadStats]);

  // 初始：配置 + 登录态
  useEffect(() => {
    let alive = true;
    // Parallel bootstrap: one RTT wave instead of config->me->list->stats.
    warmUploadConnection(); // preconnect R2 endpoint before first upload
    void Promise.allSettled([getConfig(), getMe(), listFiles(''), getStats()]).then(
      ([cfg, me, list, stats]) => {
        if (!alive) return;
        if (cfg.status === 'fulfilled') setConfig(cfg.value);
        if (me.status === 'fulfilled') {
          setUsername(me.value.username);
          setAuth('in');
          if (list.status === 'fulfilled') {
            setEntries([
              ...(list.value.folders ?? []).map(folderToEntry),
              ...(list.value.files ?? []).map(fileToEntry),
            ]);
            setPrefix(list.value.prefix ?? '');
          } else void loadList('');
          if (stats.status === 'fulfilled') setStats(stats.value);
          else void loadStats();
        } else setAuth('out');
      },
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 搜索（防抖）
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      searchFiles(q)
        .then((data) => setSearchResults(data.files ?? []))
        .catch((e: unknown) => {
          setSearchResults([]);
          setListError(e instanceof Error ? e.message : '搜索失败');
        })
        .finally(() => setSearching(false));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [query]);

  const navigate = useCallback(
    (p: string) => {
      setQuery('');
      setSearchResults(null);
      setSelected(new Set());
      void loadList(p);
    },
    [loadList],
  );

  /* ---- 上传 ---- */

  const patchUpload = useCallback((id: number, patch: Partial<UploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const processQueue = useCallback(() => {
    while (runningRef.current < 2 && queueRef.current.length > 0) {
      const id = queueRef.current.shift() as number;
      const file = filesRef.current.get(id);
      const control = controlsRef.current.get(id);
      if (!file || !control || control.cancelled) continue;
      runningRef.current++;
      patchUpload(id, { status: 'uploading', loaded: 0, speed: 0, error: undefined });
      let lastLoaded = 0;
      let lastTime = performance.now();
      let lastPatch = 0;
      uploadFile(file, control.key, control, (loaded) => {
        const now = performance.now();
        if (now - lastPatch < 200 && loaded < file.size) return;
        const dt = (now - lastTime) / 1000;
        const speed = dt > 0 ? Math.max(0, (loaded - lastLoaded) / dt) : 0;
        lastLoaded = loaded;
        lastTime = now;
        lastPatch = now;
        patchUpload(id, { loaded, speed });
      })
        .then(() => {
          patchUpload(id, { status: 'done', loaded: file.size, speed: 0 });
          refresh();
        })
        .catch((e: unknown) => {
          const message = e instanceof Error ? e.message : '上传失败';
          patchUpload(id, {
            status: control.cancelled ? 'cancelled' : 'error',
            speed: 0,
            error: control.cancelled ? undefined : message,
          });
        })
        .finally(() => {
          runningRef.current--;
          processQueue();
        });
    }
  }, [patchUpload, refresh]);

  const startUploads = useCallback(
    (pending: PendingFile[], targetPrefix: string) => {
      if (pending.length === 0) return;
      const items: UploadItem[] = pending.map(({ file, relativePath }) => {
        const id = ++uploadSeq;
        const key = targetPrefix + relativePath;
        filesRef.current.set(id, file);
        controlsRef.current.set(id, newUploadControl(key));
        queueRef.current.push(id);
        return {
          id,
          name: relativePath,
          key,
          size: file.size,
          loaded: 0,
          speed: 0,
          status: 'waiting' as const,
        };
      });
      setUploads((prev) => [...prev, ...items]);
      setUploadPanelOpen(true);
      processQueue();
    },
    [processQueue],
  );

  const cancelOneUpload = useCallback(
    (item: UploadItem) => {
      const control = controlsRef.current.get(item.id);
      if (control) cancelUpload(control);
      queueRef.current = queueRef.current.filter((id) => id !== item.id);
      if (item.status === 'waiting') patchUpload(item.id, { status: 'cancelled' });
    },
    [patchUpload],
  );

  const retryUpload = useCallback(
    (item: UploadItem) => {
      controlsRef.current.set(item.id, newUploadControl(item.key));
      queueRef.current.push(item.id);
      patchUpload(item.id, { status: 'waiting', loaded: 0, speed: 0, error: undefined });
      processQueue();
    },
    [patchUpload, processQueue],
  );

  // 窗口拖拽上传
  useEffect(() => {
    if (auth !== 'in') return;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current++;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = 0;
      setDragging(false);
      void collectDropped(e.dataTransfer as DataTransfer).then((pending) =>
        startUploads(pending, prefixRef.current),
      );
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [auth, startUploads]);

  /* ---- 快传：Ctrl+V 粘贴 + Android 系统分享 ---- */
  const quickBusyRef = useRef(false);
  const runQuick = useCallback(
    async (files: File[], text: string) => {
      if (quickBusyRef.current) return;
      quickBusyRef.current = true;
      try {
        const results: QuickResult[] = [];
        for (const file of files) {
          notify(`正在快传 ${file.name}…`);
          results.push(await quickUploadFile(file, { ttlHours: 48 }));
        }
        if (results.length === 0 && text.trim()) {
          results.push(await quickUploadText(text, { ttlHours: 48 }));
        }
        if (results.length > 0) setQuickResults(results);
      } catch (e) {
        notify(e instanceof Error ? e.message : '快传失败');
      } finally {
        quickBusyRef.current = false;
      }
    },
    [notify],
  );

  useEffect(() => {
    if (auth !== 'in') return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return; // typing in a field: normal paste
      }
      const files = Array.from(e.clipboardData?.files ?? []);
      const text = e.clipboardData?.getData('text') ?? '';
      if (files.length === 0 && !text.trim()) return;
      e.preventDefault();
      void runQuick(files, text);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [auth, runQuick]);

  useEffect(() => {
    if (auth !== 'in') return;
    if (!new URLSearchParams(window.location.search).has('from_share')) return;
    window.history.replaceState(null, '', window.location.pathname);
    void takeSharedPayload().then((payload) => {
      if (payload && (payload.files.length > 0 || payload.text.trim())) {
        void runQuick(payload.files, payload.text);
      }
    });
  }, [auth, runQuick]);

  /* ---- 派生数据 ---- */

  const displayEntries = useMemo(() => {
    const base = searchResults !== null ? searchResults.map(fileToEntry) : entries;
    const dir = sortAsc ? 1 : -1;
    return [...base].sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      if (sortField === 'size') return ((a.size ?? 0) - (b.size ?? 0)) * dir;
      if (sortField === 'time') {
        return (new Date(a.uploaded ?? 0).getTime() - new Date(b.uploaded ?? 0).getTime()) * dir;
      }
      return a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) * dir;
    });
  }, [entries, searchResults, sortField, sortAsc]);

  const selectedEntries = useMemo(
    () => displayEntries.filter((e) => selected.has(e.key)),
    [displayEntries, selected],
  );
  const allSelected = displayEntries.length > 0 && selectedEntries.length === displayEntries.length;

  const toggleSelect = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const openEntry = (entry: Entry) => {
    if (entry.isFolder) navigate(entry.key);
    else setModal({ kind: 'preview', file: entryToFile(entry) });
  };

  const afterMutation = useCallback(
    (message: string) => {
      notify(message);
      setSelected(new Set());
      if (searchResults !== null) {
        setQuery('');
        setSearchResults(null);
      }
      refresh();
    },
    [notify, refresh, searchResults],
  );

  if (auth === 'loading') {
    return (
      <div className="guest-page">
        <Loader2 className="spin" size={32} />
      </div>
    );
  }
  if (auth === 'out') {
    return (
      <LoginPage
        config={config}
        onLoggedIn={(name) => {
          setUsername(name);
          setAuth('in');
          // Bootstrap ran pre-login (401s): reload list+stats now that the
          // session cookie exists, else first login shows empty/loading.
          void loadList('');
          void loadStats();
        }}
      />
    );
  }

  const crumbs = prefix ? prefix.replace(/\/$/, '').split('/') : [];
  const usedPct = stats && stats.quotaBytes > 0 ? Math.min(100, (stats.usedBytes / stats.quotaBytes) * 100) : 0;
  const overWarn = !!stats && stats.usedBytes > stats.warnBytes;
  const activeUploads = uploads.filter((u) => u.status === 'waiting' || u.status === 'uploading').length;

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark"><HardDrive size={20} /></span>
          <span className="brand-name">Nidie Drive</span>
        </div>

        <div className="stats-box" title={stats ? `${formatBytes(stats.usedBytes)} / ${formatBytes(stats.quotaBytes)}` : ''}>
          <div className="stats-text">
            <span className={overWarn ? 'warn-text' : undefined}>
              {stats ? `${formatBytes(stats.usedBytes)} / ${formatBytes(stats.quotaBytes)}` : '空间统计加载中…'}
            </span>
            <span className="muted">
              {stats
                ? `${stats.fileCount} 个文件` +
                  (stats.trashBytes ? ` · 回收站 ${formatBytes(stats.trashBytes)}` : '')
                : ''}
            </span>
            <button
              className="icon-btn icon-btn-sm"
              title="重新校准空间统计"
              aria-label="重新校准空间统计"
              disabled={calibrating}
              onClick={() => {
                setCalibrating(true);
                recalibrateStats()
                  .then((s) => {
                    if (s && typeof s.usedBytes === 'number') setStats(s);
                    else return loadStats();
                  })
                  .then(() => notify('统计已校准'))
                  .catch((e: unknown) => notify(e instanceof Error ? e.message : '校准失败'))
                  .finally(() => setCalibrating(false));
              }}
            >
              <RefreshCw size={14} className={calibrating ? 'spin' : undefined} />
            </button>
          </div>
          <div className="stats-bar">
            <div
              className={`stats-fill${overWarn ? ' stats-fill-warn' : ''}`}
              style={{ width: `${usedPct}%` }}
            />
          </div>
          {overWarn && <span className="warn-text small-text">空间用量已接近上限</span>}
        </div>

        <div className="header-actions">
          <button className="btn btn-ghost" onClick={() => setSharesOpen(true)}>
            <Link2 size={16} /> <span className="hide-mobile">分享管理</span>
          </button>
          <button className="btn btn-ghost" onClick={() => setTrashOpen(true)}>
            <Trash2 size={16} /> <span className="hide-mobile">回收站</span>
          </button>
          <button
            className="icon-btn"
            onClick={() => setSettingsOpen(true)}
            aria-label="设置"
            title="设置（WebDAV 挂载）"
          >
            <Settings size={18} />
          </button>
          <button className="icon-btn" onClick={toggle} aria-label="切换深色/浅色" title="切换主题">
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <span className="muted hide-mobile">{username}</span>
          <button
            className="icon-btn"
            aria-label="退出登录"
            title="退出登录"
            onClick={() => {
              void logout().catch(() => undefined).finally(() => setAuth('out'));
            }}
          >
            <LogOut size={18} />
          </button>
        </div>
      </header>

      <div className="toolbar">
        <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
          <Upload size={16} /> 上传
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []).map((file) => ({
              file,
              relativePath: file.webkitRelativePath || file.name,
            }));
            startUploads(files, prefix);
            e.target.value = '';
          }}
        />
        <button className="btn btn-ghost" onClick={() => setQuickOpen(true)} title="生成短链+二维码+取件码（也可 Ctrl+V 粘贴）">
          <Zap size={16} /> 快传
        </button>
        <Suspense fallback={null}><PickupBox compact /></Suspense>
        <button className="btn btn-ghost" onClick={() => setModal({ kind: 'newFolder' })}>
          <FolderPlus size={16} /> 新建文件夹
        </button>
        <a className="btn btn-ghost" href={adminZipUrl(prefix)} title="把当前文件夹流式打包为 ZIP 下载">
          <Download size={16} /> 打包下载
        </a>

        <div className="search-box">
          <Search size={16} className="muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索文件…"
            aria-label="搜索文件"
          />
          {query && (
            <button className="icon-btn icon-btn-sm" aria-label="清除搜索" onClick={() => setQuery('')}>
              <X size={14} />
            </button>
          )}
        </div>

        <div className="toolbar-right">
          <label className="sort-label">
            <span className="hide-mobile muted">排序</span>
            <select
              value={sortField}
              onChange={(e) => setSortField(e.target.value as SortField)}
              aria-label="排序方式"
            >
              <option value="name">名称</option>
              <option value="size">大小</option>
              <option value="time">时间</option>
            </select>
          </label>
          <button
            className="icon-btn"
            onClick={() => setSortAsc((v) => !v)}
            aria-label={sortAsc ? '当前升序，点击切换降序' : '当前降序，点击切换升序'}
            title={sortAsc ? '升序' : '降序'}
          >
            {sortAsc ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
          </button>
          <div className="view-toggle" role="group" aria-label="视图切换">
            <button
              className={`icon-btn${view === 'list' ? ' icon-btn-active' : ''}`}
              aria-label="列表视图"
              onClick={() => {
                setView('list');
                localStorage.setItem('nidie-drive-view', 'list');
              }}
            >
              <List size={16} />
            </button>
            <button
              className={`icon-btn${view === 'grid' ? ' icon-btn-active' : ''}`}
              aria-label="网格视图"
              onClick={() => {
                setView('grid');
                localStorage.setItem('nidie-drive-view', 'grid');
              }}
            >
              <LayoutGrid size={16} />
            </button>
          </div>
          <button className="icon-btn" onClick={refresh} aria-label="刷新" title="刷新">
            <RefreshCw size={16} className={loading ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      <nav className="breadcrumbs main-crumbs" aria-label="路径">
        {searchResults !== null ? (
          <span className="crumb-static">
            <Search size={15} /> 「{query.trim()}」的搜索结果（{displayEntries.length}）
          </span>
        ) : (
          <>
            <button className="crumb" onClick={() => navigate('')}>
              <Home size={15} /> 全部文件
            </button>
            {crumbs.map((part, i) => {
              const target = crumbs.slice(0, i + 1).join('/') + '/';
              return (
                <span key={target} className="crumb-wrap">
                  <ChevronRight size={14} className="muted" />
                  <button className="crumb" onClick={() => navigate(target)}>{part}</button>
                </span>
              );
            })}
          </>
        )}
      </nav>

      {selectedEntries.length > 0 && (
        <div className="selection-bar">
          <span>已选 {selectedEntries.length} 项</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setModal({ kind: 'move', entries: selectedEntries })}>
            <FolderInput size={15} /> 移动
          </button>
          <button className="btn btn-ghost btn-sm danger-text" onClick={() => setModal({ kind: 'delete', entries: selectedEntries })}>
            <Trash2 size={15} /> 删除
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set())}>
            <X size={15} /> 取消选择
          </button>
        </div>
      )}

      <main className="file-area">
        {listError && <p className="form-error banner-error">{listError}</p>}
        {(loading || searching) && displayEntries.length === 0 ? (
          <div className="guest-center">
            <Loader2 className="spin" size={28} />
            <p className="muted">加载中…</p>
          </div>
        ) : displayEntries.length === 0 ? (
          <div className="guest-center empty-state">
            <HardDrive size={40} className="muted" />
            <p>{searchResults !== null ? '没有找到匹配的文件' : '这里还是空的'}</p>
            {searchResults === null && (
              <p className="muted small-text">把文件拖到窗口里，或点上方「上传」按钮</p>
            )}
          </div>
        ) : view === 'list' ? (
          <div className="file-table-wrap">
            <table className="file-table">
              <thead>
                <tr>
                  <th className="col-check">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      aria-label="全选"
                      onChange={() =>
                        setSelected(allSelected ? new Set() : new Set(displayEntries.map((e) => e.key)))
                      }
                    />
                  </th>
                  <th>名称</th>
                  <th className="col-size">大小</th>
                  <th className="col-time hide-mobile">修改时间</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {displayEntries.map((entry) => (
                  <tr key={entry.key} className={selected.has(entry.key) ? 'row-selected' : undefined}>
                    <td className="col-check">
                      <input
                        type="checkbox"
                        checked={selected.has(entry.key)}
                        aria-label={`选择 ${entry.name}`}
                        onChange={() => toggleSelect(entry.key)}
                      />
                    </td>
                    <td>
                      <button className="entry-name" onClick={() => openEntry(entry)} title={entry.key}>
                        <EntryIcon entry={entry} />
                        <span className="entry-name-text">
                          {entry.name}
                          {searchResults !== null && (
                            <small className="muted entry-path">{entry.key}</small>
                          )}
                        </span>
                      </button>
                    </td>
                    <td className="col-size muted">{entry.isFolder ? '—' : formatBytes(entry.size)}</td>
                    <td className="col-time muted hide-mobile">{entry.uploaded ? formatDate(entry.uploaded) : '—'}</td>
                    <td className="col-actions">
                      <EntryActions entry={entry} setModal={setModal} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="file-grid">
            {displayEntries.map((entry) => (
              <div key={entry.key} className={`grid-card${selected.has(entry.key) ? ' row-selected' : ''}`}>
                <input
                  type="checkbox"
                  className="grid-check"
                  checked={selected.has(entry.key)}
                  aria-label={`选择 ${entry.name}`}
                  onChange={() => toggleSelect(entry.key)}
                />
                <button className="grid-open" onClick={() => openEntry(entry)} title={entry.key}>
                  <GridThumb entry={entry} />
                  <span className="grid-name">{entry.name}</span>
                  <span className="muted small-text">
                    {entry.isFolder ? '文件夹' : formatBytes(entry.size)}
                  </span>
                </button>
                <div className="grid-actions">
                  <EntryActions entry={entry} setModal={setModal} />
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {dragging && (
        <div className="drop-overlay">
          <Upload size={44} />
          <p>松开鼠标，上传到 {prefix ? `/${prefix}` : '根目录'}</p>
        </div>
      )}

      {uploads.length > 0 && (
        <div className="upload-panel">
          <div className="upload-panel-head">
            <button className="upload-panel-title" onClick={() => setUploadPanelOpen((v) => !v)}>
              上传队列
              {activeUploads > 0 ? `（${activeUploads} 个进行中）` : `（${uploads.length} 个）`}
            </button>
            <button
              className="icon-btn icon-btn-sm"
              aria-label="清除已完成"
              title="清除已完成/已取消"
              onClick={() =>
                setUploads((prev) =>
                  prev.filter((u) => u.status === 'waiting' || u.status === 'uploading' || u.status === 'error'),
                )
              }
            >
              <Check size={15} />
            </button>
            <button
              className="icon-btn icon-btn-sm"
              aria-label="关闭上传面板"
              onClick={() => {
                if (activeUploads === 0) setUploads([]);
                else setUploadPanelOpen(false);
              }}
            >
              <X size={15} />
            </button>
          </div>
          {uploadPanelOpen && (
            <ul className="upload-list">
              {uploads.map((u) => {
                const pct = u.size > 0 ? Math.min(100, (u.loaded / u.size) * 100) : u.status === 'done' ? 100 : 0;
                return (
                  <li key={u.id} className="upload-item">
                    <div className="upload-item-row">
                      <span className="upload-name" title={u.name}>{u.name}</span>
                      <span className="muted small-text upload-status">
                        {u.status === 'waiting' && '等待中'}
                        {u.status === 'uploading' &&
                          `${pct.toFixed(0)}% · ${formatBytes(u.loaded)}/${formatBytes(u.size)}` +
                            (u.speed > 0 ? ` · ${formatBytes(u.speed)}/s` : '')}
                        {u.status === 'done' && '已完成'}
                        {u.status === 'cancelled' && '已取消'}
                        {u.status === 'error' && (u.error ?? '失败')}
                      </span>
                      {(u.status === 'waiting' || u.status === 'uploading') && (
                        <button
                          className="icon-btn icon-btn-sm"
                          aria-label={`取消上传 ${u.name}`}
                          title="取消上传"
                          onClick={() => cancelOneUpload(u)}
                        >
                          <X size={15} />
                        </button>
                      )}
                      {(u.status === 'error' || u.status === 'cancelled') && (
                        <button
                          className="icon-btn icon-btn-sm"
                          aria-label={`重试上传 ${u.name}`}
                          title="重试"
                          onClick={() => retryUpload(u)}
                        >
                          <RotateCcw size={15} />
                        </button>
                      )}
                    </div>
                    <div className="upload-bar">
                      <div
                        className={`upload-fill${u.status === 'error' ? ' upload-fill-error' : ''}${u.status === 'done' ? ' upload-fill-done' : ''}`}
                        style={{ width: `${u.status === 'done' ? 100 : pct}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <Suspense fallback={null}>
      {modal?.kind === 'newFolder' && (
        <NewFolderModal prefix={prefix} onClose={() => setModal(null)} onDone={afterMutation} />
      )}
      {modal?.kind === 'rename' && (
        <RenameModal entry={modal.entry} onClose={() => setModal(null)} onDone={afterMutation} />
      )}
      {modal?.kind === 'move' && (
        <MoveModal entries={modal.entries} onClose={() => setModal(null)} onDone={afterMutation} />
      )}
      {modal?.kind === 'delete' && (
        <DeleteModal entries={modal.entries} onClose={() => setModal(null)} onDone={afterMutation} />
      )}
      {modal?.kind === 'share' && (
        <ShareModal entry={modal.entry} onClose={() => setModal(null)} onDone={notify} />
      )}
      {modal?.kind === 'preview' && (
        <PreviewModal file={modal.file} onClose={() => setModal(null)} />
      )}
      {sharesOpen && <ShareDrawer onClose={() => setSharesOpen(false)} notify={notify} />}
      {trashOpen && (
        <TrashDrawer onClose={() => setTrashOpen(false)} notify={notify} onChanged={refresh} />
      )}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} notify={notify} />}
      {quickOpen && (
        <QuickUploadModal
          onClose={() => setQuickOpen(false)}
          notify={notify}
          onDone={(results: QuickResult[]) => {
            setQuickOpen(false);
            setQuickResults(results);
          }}
        />
      )}
      {quickResults && (
        <QuickResultModal results={quickResults} onClose={() => setQuickResults(null)} notify={notify} />
      )}
      </Suspense>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function EntryActions({
  entry,
  setModal,
}: {
  entry: Entry;
  setModal: (m: ModalState) => void;
}) {
  return (
    <span className="entry-actions">
      {!entry.isFolder && (
        <>
          <button
            className="icon-btn"
            title="预览"
            aria-label={`预览 ${entry.name}`}
            onClick={() => setModal({ kind: 'preview', file: entryToFile(entry) })}
          >
            <Eye size={16} />
          </button>
          <a className="icon-btn" title="下载" aria-label={`下载 ${entry.name}`} href={downloadUrl(entry.key)}>
            <Download size={16} />
          </a>
        </>
      )}
      <button
        className="icon-btn"
        title="分享"
        aria-label={`分享 ${entry.name}`}
        onClick={() => setModal({ kind: 'share', entry })}
      >
        <Share2 size={16} />
      </button>
      <button
        className="icon-btn"
        title="重命名"
        aria-label={`重命名 ${entry.name}`}
        onClick={() => setModal({ kind: 'rename', entry })}
      >
        <Pencil size={16} />
      </button>
      <button
        className="icon-btn"
        title="移动"
        aria-label={`移动 ${entry.name}`}
        onClick={() => setModal({ kind: 'move', entries: [entry] })}
      >
        <FolderInput size={16} />
      </button>
      <button
        className="icon-btn danger-text"
        title="删除"
        aria-label={`删除 ${entry.name}`}
        onClick={() => setModal({ kind: 'delete', entries: [entry] })}
      >
        <Trash2 size={16} />
      </button>
    </span>
  );
}

/* 拖拽：支持拖入文件夹（递归展开，保留相对路径） */
async function collectDropped(dt: DataTransfer): Promise<PendingFile[]> {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === 'file');
  const entries = items
    .map((i) => (typeof i.webkitGetAsEntry === 'function' ? i.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) {
    return Array.from(dt.files).map((file) => ({ file, relativePath: file.name }));
  }
  const out: PendingFile[] = [];
  async function walk(entry: FileSystemEntry, path: string): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) =>
        (entry as FileSystemFileEntry).file(resolve, () => resolve(null)),
      );
      if (file) out.push({ file, relativePath: path + entry.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve) =>
          reader.readEntries(resolve, () => resolve([])),
        );
        if (batch.length === 0) break;
        for (const child of batch) await walk(child, `${path}${entry.name}/`);
      }
    }
  }
  for (const entry of entries) await walk(entry, '');
  return out;
}
