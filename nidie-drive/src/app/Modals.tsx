import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  Folder,
  Home,
  Inbox,
  Link2,
  Loader2,
  Lock,
  Settings,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  createFolder,
  createInbox,
  createShare,
  createToken,
  deleteToken,
  deleteEntries,
  deleteInbox,
  deleteShare,
  deleteTrash,
  downloadUrl,
  disableInbox,
  emptyTrash,
  enableInbox,
  getWebDavInfo,
  listFiles,
  listInboxes,
  listShares,
  listTokens,
  listTrash,
  moveEntry,
  previewUrl,
  renameEntry,
  resetWebDavPassword,
  restoreTrash,
  type FileEntry,
  type Inbox as InboxType,
  type FolderEntry,
  type ApiToken,
  type Share,
  type TrashItem,
  type WebDavInfo,
} from './api';
import { Modal, type Entry } from './components';
import {
  copyText,
  fileKind,
  formatBytes,
  formatDate,
  parentPrefix,
  remainingText,
  renderMarkdown,
  validName,
} from './utils';

type Done = (message: string) => void;

function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export function NewFolderModal({
  prefix,
  onClose,
  onDone,
}: {
  prefix: string;
  onClose: () => void;
  onDone: Done;
}) {
  const [name, setName] = useState('');
  const { busy, error, setError, run } = useBusy();
  return (
    <Modal title="新建文件夹" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const invalid = validName(name);
          if (invalid) return setError(invalid);
          void run(async () => {
            await createFolder(`${prefix}${name.trim()}/`);
            onDone(`已创建文件夹「${name.trim()}」`);
            onClose();
          });
        }}
      >
        <label className="field">
          <span>文件夹名称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="例如：照片" />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy && <Loader2 className="spin" size={15} />} 创建
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function RenameModal({
  entry,
  onClose,
  onDone,
}: {
  entry: Entry;
  onClose: () => void;
  onDone: Done;
}) {
  const [name, setName] = useState(entry.name);
  const { busy, error, setError, run } = useBusy();
  return (
    <Modal title="重命名" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const invalid = validName(name);
          if (invalid) return setError(invalid);
          const trimmed = name.trim();
          if (trimmed === entry.name) return onClose();
          void run(async () => {
            const to = parentPrefix(entry.key) + trimmed + (entry.isFolder ? '/' : '');
            await renameEntry(entry.key, to);
            onDone(`已重命名为「${trimmed}」`);
            onClose();
          });
        }}
      >
        <label className="field">
          <span>新名称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy && <Loader2 className="spin" size={15} />} 保存
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteModal({
  entries,
  onClose,
  onDone,
}: {
  entries: Entry[];
  onClose: () => void;
  onDone: Done;
}) {
  const { busy, error, run } = useBusy();
  const hasFolder = entries.some((e) => e.isFolder);
  return (
    <Modal title="确认删除" onClose={onClose}>
      <p>
        将把 {entries.length} 项{hasFolder ? '（文件夹内的全部内容一并）' : ''}移入回收站，30 天后自动彻底删除，期间可恢复：
      </p>
      <ul className="delete-list">
        {entries.slice(0, 8).map((e) => (
          <li key={e.key}>{e.name}{e.isFolder ? '（文件夹）' : ''}</li>
        ))}
        {entries.length > 8 && <li className="muted">…等共 {entries.length} 项</li>}
      </ul>
      {error && <p className="form-error">{error}</p>}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>取消</button>
        <button
          className="btn btn-danger"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await deleteEntries(entries.map((e) => e.key));
              onDone(`已移入回收站 ${entries.length} 项`);
              onClose();
            })
          }
        >
          {busy && <Loader2 className="spin" size={15} />} 删除
        </button>
      </div>
    </Modal>
  );
}

export function MoveModal({
  entries,
  onClose,
  onDone,
}: {
  entries: Entry[];
  onClose: () => void;
  onDone: Done;
}) {
  const [browse, setBrowse] = useState('');
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const { busy, error, setError, run } = useBusy();

  useEffect(() => {
    let alive = true;
    setLoading(true);
    listFiles(browse)
      .then((data) => {
        if (alive) setFolders(data.folders ?? []);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : '加载文件夹失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [browse, setError]);

  const crumbs = browse ? browse.replace(/\/$/, '').split('/') : [];
  const movingKeys = useMemo(() => new Set(entries.map((e) => e.key)), [entries]);
  const invalidReason = useMemo(() => {
    for (const e of entries) {
      if (e.isFolder && (browse === e.key || browse.startsWith(e.key))) {
        return '不能把文件夹移动到它自己里面';
      }
      if (parentPrefix(e.key) === browse) return '已在目标文件夹中';
    }
    return null;
  }, [entries, browse]);

  return (
    <Modal title={`移动 ${entries.length} 项到…`} onClose={onClose}>
      <nav className="breadcrumbs" aria-label="目标路径">
        <button className="crumb" onClick={() => setBrowse('')}>
          <Home size={15} /> 全部文件
        </button>
        {crumbs.map((part, i) => {
          const target = crumbs.slice(0, i + 1).join('/') + '/';
          return (
            <span key={target} className="crumb-wrap">
              <ChevronRight size={14} className="muted" />
              <button className="crumb" onClick={() => setBrowse(target)}>{part}</button>
            </span>
          );
        })}
      </nav>
      <div className="move-list">
        {loading ? (
          <div className="guest-center small"><Loader2 className="spin" size={22} /></div>
        ) : folders.length === 0 ? (
          <p className="muted guest-empty">这里没有子文件夹</p>
        ) : (
          folders.map((f) => (
            <button
              key={f.prefix}
              className="guest-row"
              disabled={movingKeys.has(f.prefix)}
              onClick={() => setBrowse(f.prefix)}
            >
              <Folder size={19} className="folder-icon" />
              <span className="guest-row-name">{f.name}</span>
              <ChevronRight size={16} className="muted" />
            </button>
          ))
        )}
      </div>
      <p className="muted small-text">目标：{browse ? `/${browse}` : '/（根目录）'}</p>
      {(error || invalidReason) && <p className="form-error">{error ?? invalidReason}</p>}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>取消</button>
        <button
          className="btn btn-primary"
          disabled={busy || !!invalidReason}
          onClick={() =>
            void run(async () => {
              for (const e of entries) {
                await moveEntry(e.key, browse + e.name + (e.isFolder ? '/' : ''));
              }
              onDone(`已移动 ${entries.length} 项`);
              onClose();
            })
          }
        >
          {busy && <Loader2 className="spin" size={15} />} 移动到此处
        </button>
      </div>
    </Modal>
  );
}

const EXPIRY_OPTIONS: { label: string; value: 1 | 7 | 30 | null }[] = [
  { label: '1 天', value: 1 },
  { label: '7 天', value: 7 },
  { label: '30 天', value: 30 },
  { label: '永久', value: null },
];

export function fullShareUrl(path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  return window.location.origin + (path.startsWith('/') ? path : `/${path}`);
}

export function ShareModal({
  entry,
  onClose,
  onDone,
}: {
  entry: Entry;
  onClose: () => void;
  onDone: Done;
}) {
  const [password, setPassword] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<1 | 7 | 30 | null>(7);
  const [maxDownloads, setMaxDownloads] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, setError, run } = useBusy();

  async function copy(linkText: string) {
    const ok = await copyText(linkText);
    setCopied(ok);
    if (!ok) setError('复制失败，请手动选中链接复制');
    window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Modal title={`分享「${entry.name}」`} onClose={onClose}>
      {link ? (
        <>
          <p className="muted">分享链接已生成{password ? '（访问需要密码）' : ''}：</p>
          <div className="share-link-row">
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="分享链接" />
            <button className="btn btn-primary" onClick={() => void copy(link)}>
              {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? '已复制' : '复制'}
            </button>
          </div>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={onClose}>关闭</button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            let max: number | null = null;
            if (maxDownloads.trim()) {
              max = Number(maxDownloads);
              if (!Number.isInteger(max) || max <= 0) return setError('最大下载次数需为正整数');
            }
            void run(async () => {
              const res = await createShare({
                key: entry.key,
                isFolder: entry.isFolder,
                ...(password ? { password } : {}),
                expiresInDays,
                maxDownloads: max,
              });
              setLink(fullShareUrl(res.path));
              onDone('分享链接已创建');
            });
          }}
        >
          <label className="field">
            <span>访问密码（可选）</span>
            <input
              type="text"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="留空则任何人可访问"
              autoComplete="off"
            />
          </label>
          <div className="field">
            <span>有效期</span>
            <div className="pill-row">
              {EXPIRY_OPTIONS.map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={`pill${expiresInDays === opt.value ? ' pill-active' : ''}`}
                  onClick={() => setExpiresInDays(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            <span>最大下载次数（可选）</span>
            <input
              type="number"
              min={1}
              inputMode="numeric"
              value={maxDownloads}
              onChange={(e) => setMaxDownloads(e.target.value)}
              placeholder="留空则不限"
            />
          </label>
          {error && <p className="form-error">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? <Loader2 className="spin" size={15} /> : <Link2 size={15} />} 生成链接
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function shareStatus(s: Share): { label: string; cls: string } {
  if (s.revoked) return { label: '已撤销', cls: 'status-dead' };
  if (s.expiresAt && new Date(s.expiresAt).getTime() <= Date.now()) return { label: '已过期', cls: 'status-dead' };
  if (s.maxDownloads != null && s.downloadCount >= s.maxDownloads) return { label: '次数已用完', cls: 'status-dead' };
  return { label: '生效中', cls: 'status-live' };
}

export function ShareDrawer({ onClose, notify }: { onClose: () => void; notify: Done }) {
  const [shares, setShares] = useState<Share[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await listShares();
      setShares(data.shares ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载分享列表失败');
    }
  }, []);

  useEffect(() => {
    void load();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [load, onClose]);

  async function revoke(id: string) {
    try {
      await deleteShare(id);
      setConfirmId(null);
      notify('分享已撤销');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '撤销失败');
    }
  }

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" aria-label="分享管理">
        <div className="modal-head">
          <h2>分享管理</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>
        <div className="drawer-body">
          {error && <p className="form-error">{error}</p>}
          {shares === null && !error && (
            <div className="guest-center small"><Loader2 className="spin" size={24} /></div>
          )}
          {shares !== null && shares.length === 0 && (
            <p className="muted guest-empty">还没有任何分享，在文件上点分享按钮创建。</p>
          )}
          {shares?.map((s) => {
            const status = shareStatus(s);
            const name = s.key.replace(/\/$/, '').split('/').pop() || s.key;
            return (
              <div key={s.id} className="share-item">
                <div className="share-item-head">
                  <span className="share-item-name" title={s.key}>
                    {s.isFolder && <Folder size={15} className="folder-icon" />} {name}
                  </span>
                  <span className={`status-badge ${status.cls}`}>{status.label}</span>
                </div>
                <p className="muted small-text">
                  创建于 {formatDate(s.createdAt)} · {remainingText(s.expiresAt)}
                  {s.hasPassword && <> · <Lock size={12} /> 有密码</>}
                </p>
                <p className="muted small-text">
                  已下载 {s.downloadCount} 次{s.maxDownloads != null ? ` / 上限 ${s.maxDownloads} 次` : ''}
                </p>
                <div className="share-item-actions">
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      void copyText(fullShareUrl(s.path)).then((ok) => {
                        if (ok) {
                          setCopiedId(s.id);
                          window.setTimeout(() => setCopiedId(null), 2000);
                        } else {
                          setError('复制失败');
                        }
                      });
                    }}
                  >
                    {copiedId === s.id ? <Check size={14} /> : <Copy size={14} />}
                    {copiedId === s.id ? '已复制' : '复制链接'}
                  </button>
                  {!s.revoked &&
                    (confirmId === s.id ? (
                      <button className="btn btn-danger btn-sm" onClick={() => void revoke(s.id)}>
                        确认撤销？
                      </button>
                    ) : (
                      <button className="btn btn-ghost btn-sm danger-text" onClick={() => setConfirmId(s.id)}>
                        <Ban size={14} /> 撤销
                      </button>
                    ))}
                </div>
              </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
}


export function TrashDrawer({
  onClose,
  notify,
  onChanged,
}: {
  onClose: () => void;
  notify: Done;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await listTrash();
      setItems(data.items ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载回收站失败');
    }
  }, []);

  useEffect(() => {
    void load();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [load, onClose]);

  async function act(id: string, fn: () => Promise<string>) {
    setBusyId(id);
    try {
      notify(await fn());
      setConfirmId(null);
      setConfirmEmpty(false);
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  }

  const totalBytes = (items ?? []).reduce((sum, i) => sum + i.size, 0);

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" aria-label="回收站">
        <div className="modal-head">
          <h2>回收站</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>
        <div className="drawer-body">
          <p className="muted small-text">
            删除的文件保留 30 天后自动彻底删除，期间占用空间
            {items && items.length > 0 ? `（共 ${formatBytes(totalBytes)}）` : ''}。
          </p>
          {error && <p className="form-error">{error}</p>}
          {items === null && !error && (
            <div className="guest-center small"><Loader2 className="spin" size={24} /></div>
          )}
          {items !== null && items.length === 0 && (
            <p className="muted guest-empty">回收站是空的。</p>
          )}
          {items?.map((item) => (
            <div key={item.id} className="share-item">
              <div className="share-item-head">
                <span className="share-item-name" title={item.originalKey}>
                  {item.isFolder && <Folder size={15} className="folder-icon" />} {item.name}
                </span>
                <span className="muted small-text">{formatBytes(item.size)}</span>
              </div>
              <p className="muted small-text">
                原路径：{item.originalKey}
                {item.isFolder ? `（${item.fileCount} 个文件）` : ''}
              </p>
              <p className="muted small-text">
                删除于 {formatDate(item.deletedAt)} · {formatDate(item.expiresAt)} 自动彻底删除
              </p>
              <div className="share-item-actions">
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={busyId === item.id}
                  onClick={() =>
                    void act(item.id, async () => {
                      const r = await restoreTrash(item.id);
                      return r.renamed
                        ? `已恢复为「${r.restoredKey.replace(/\/$/, '').split('/').pop()}」（原路径已有同名）`
                        : `已恢复「${item.name}」`;
                    })
                  }
                >
                  <Undo2 size={14} /> 恢复
                </button>
                {confirmId === item.id ? (
                  <button
                    className="btn btn-danger btn-sm"
                    disabled={busyId === item.id}
                    onClick={() =>
                      void act(item.id, async () => {
                        await deleteTrash(item.id);
                        return `已彻底删除「${item.name}」`;
                      })
                    }
                  >
                    确认彻底删除？
                  </button>
                ) : (
                  <button
                    className="btn btn-ghost btn-sm danger-text"
                    onClick={() => setConfirmId(item.id)}
                  >
                    <Trash2 size={14} /> 彻底删除
                  </button>
                )}
              </div>
            </div>
          ))}
          {items !== null && items.length > 0 && (
            <div className="share-item-actions">
              {confirmEmpty ? (
                <button
                  className="btn btn-danger btn-sm"
                  disabled={busyId !== null}
                  onClick={() =>
                    void act('__empty__', async () => {
                      const r = await emptyTrash();
                      return `回收站已清空（${r.purged} 项）`;
                    })
                  }
                >
                  确认清空回收站？不可恢复
                </button>
              ) : (
                <button className="btn btn-ghost btn-sm danger-text" onClick={() => setConfirmEmpty(true)}>
                  <Trash2 size={14} /> 清空回收站
                </button>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}


const PAT_SCOPES: { value: string; label: string }[] = [
  { value: 'quick:write', label: '快传上传' },
  { value: 'nas:sync', label: 'NAS 同步' },
  { value: 'admin:read', label: '只读管理' },
];

function PatSection({ notify }: { notify: Done }) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['quick:write']);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, run } = useBusy();

  const load = useCallback(() => {
    listTokens()
      .then((d) => setTokens(d.tokens ?? []))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : '加载令牌失败'));
  }, []);
  useEffect(load, [load]);

  return (
    <>
      <h3 className="settings-heading">
        <Lock size={15} /> 访问令牌（PAT）
      </h3>
      <p className="muted small-text">
        给 iOS 快捷指令、Windows 右键快传、NAS 脚本用的独立令牌。明文只在创建时显示一次，
        服务器只存哈希；泄露时吊销即可，不影响网页登录。
      </p>
      {error && <p className="form-error">{error}</p>}
      {created && (
        <label className="field">
          <span>新令牌（只显示这一次，立即保存）</span>
          <span className="copy-row">
            <input readOnly value={created} onFocus={(e) => e.target.select()} />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                void copyText(created).then((ok) => {
                  setCopied(ok);
                  window.setTimeout(() => setCopied(false), 2000);
                })
              }
            >
              {copied ? <Check size={14} /> : <Copy size={14} />} 复制
            </button>
          </span>
        </label>
      )}
      {tokens === null && !error && (
        <div className="guest-center small"><Loader2 className="spin" size={20} /></div>
      )}
      {tokens?.map((t) => (
        <div className="share-item" key={t.id}>
          <div className="share-item-head">
            <span className="share-item-name">{t.name}</span>
            <span className="muted small-text">{t.scopes.join(', ')}</span>
          </div>
          <p className="muted small-text">
            创建 {formatDate(t.createdAt)}
            {t.lastUsedAt ? ` · 最近使用 ${formatDate(t.lastUsedAt)}` : ' · 从未使用'}
            {t.expiresAt ? ` · ${remainingText(t.expiresAt)}` : ' · 永不过期'}
          </p>
          <div className="share-item-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm danger-text"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await deleteToken(t.id);
                  notify('令牌已吊销');
                  load();
                })
              }
            >
              <Ban size={14} /> 吊销
            </button>
          </div>
        </div>
      ))}
      <label className="field">
        <span>新令牌名称（如 iPhone 快捷指令）</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="令牌名称" />
      </label>
      <div className="quick-options">
        {PAT_SCOPES.map((scope) => (
          <label className="quick-burn" key={scope.value}>
            <input
              type="checkbox"
              checked={scopes.includes(scope.value)}
              onChange={(e) =>
                setScopes((prev) =>
                  e.target.checked ? [...prev, scope.value] : prev.filter((v) => v !== scope.value),
                )
              }
            />
            {scope.label}（{scope.value}）
          </label>
        ))}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !name.trim() || scopes.length === 0}
          onClick={() =>
            void run(async () => {
              const r = await createToken({ name: name.trim(), scopes });
              setCreated(r.token);
              setName('');
              notify('令牌已创建，请立即保存');
              load();
            })
          }
        >
          {busy && <Loader2 className="spin" size={15} />} 创建令牌
        </button>
      </div>
    </>
  );
}

function InboxSection({ notify }: { notify: Done }) {
  const [inboxes, setInboxes] = useState<InboxType[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [password, setPassword] = useState('');
  const [days, setDays] = useState(7);
  const [maxTotalMb, setMaxTotalMb] = useState('');
  const [webhook, setWebhook] = useState('');
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const { busy, run } = useBusy();

  const load = useCallback(() => {
    listInboxes()
      .then((d) => setInboxes(d.inboxes ?? []))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : '加载收集箱失败'));
  }, []);
  useEffect(load, [load]);

  return (
    <>
      <h3 className="settings-heading">
        <Inbox size={15} /> 文件收集箱（Drop）
      </h3>
      <p className="muted small-text">
        生成只写链接发给别人，对方免登录上传、看不到任何已上传文件；
        文件落到 inbox/ 前缀，NAS 每 10 分钟自动抽干（见 scripts/nas/）。
      </p>
      {error && <p className="form-error">{error}</p>}
      {inboxes === null && !error && (
        <div className="guest-center small"><Loader2 className="spin" size={20} /></div>
      )}
      {inboxes?.map((box) => {
        const url = `${window.location.origin}${box.path}`;
        return (
          <div className="share-item" key={box.slug}>
            <div className="share-item-head">
              <span className="share-item-name">{box.title}</span>
              <span className="muted small-text">
                {box.isActive ? remainingText(box.expiresAt) : '已停用'}
              </span>
            </div>
            <p className="muted small-text">
              已收 {box.uploadedCount} 个文件 · {formatBytes(box.uploadedBytes)}
              {box.maxTotalSize ? ` / ${formatBytes(box.maxTotalSize)}` : ''}
              {box.hasPassword ? ' · 密码保护' : ''}
              {box.hasWebhook ? ' · Webhook 通知' : ''}
            </p>
            <div className="share-item-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  void copyText(url).then((ok) => {
                    if (ok) {
                      setCopiedSlug(box.slug);
                      window.setTimeout(() => setCopiedSlug(null), 2000);
                    }
                  })
                }
              >
                {copiedSlug === box.slug ? <Check size={14} /> : <Copy size={14} />} 复制链接
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (box.isActive) await disableInbox(box.slug);
                    else await enableInbox(box.slug);
                    notify(box.isActive ? '收集箱已停用' : '收集箱已启用');
                    load();
                  })
                }
              >
                {box.isActive ? '停用' : '启用'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm danger-text"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await deleteInbox(box.slug);
                    notify('收集箱已删除（已上传文件保留在 inbox/）');
                    load();
                  })
                }
              >
                <Trash2 size={14} /> 删除
              </button>
            </div>
          </div>
        );
      })}
      <label className="field">
        <span>新收集箱标题（如 收作业 / 客户传图）</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="收集箱标题" />
      </label>
      <div className="quick-options">
        <label className="field">
          <span>访问密码（可选）</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="留空免密"
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>有效期（天）</span>
          <input
            type="number"
            min={1}
            max={365}
            value={days}
            onChange={(e) => setDays(Number(e.target.value) || 7)}
          />
        </label>
        <label className="field">
          <span>总量上限 MB（可选）</span>
          <input
            type="number"
            min={1}
            value={maxTotalMb}
            onChange={(e) => setMaxTotalMb(e.target.value)}
            placeholder="留空不限"
          />
        </label>
      </div>
      <label className="field">
        <span>上传完成 Webhook（可选，仅 https）</span>
        <input
          value={webhook}
          onChange={(e) => setWebhook(e.target.value)}
          placeholder="https://…（Telegram/Bark/Gotify 等）"
        />
      </label>
      <div className="modal-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !title.trim()}
          onClick={() =>
            void run(async () => {
              const created = await createInbox({
                title: title.trim(),
                ...(password ? { password } : {}),
                expiresInDays: days,
                ...(maxTotalMb
                  ? { maxTotalSize: Math.round(Number(maxTotalMb) * 1024 * 1024) }
                  : {}),
                ...(webhook.trim() ? { notifyWebhook: webhook.trim() } : {}),
              });
              setTitle('');
              setPassword('');
              setWebhook('');
              setMaxTotalMb('');
              notify(`收集箱已创建：${window.location.origin}${created.path}`);
              load();
            })
          }
        >
          {busy && <Loader2 className="spin" size={15} />} 创建收集箱
        </button>
      </div>
    </>
  );
}

export function SettingsModal({ onClose, notify }: { onClose: () => void; notify: Done }) {
  const [info, setInfo] = useState<WebDavInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const { busy, run } = useBusy();

  useEffect(() => {
    getWebDavInfo()
      .then(setInfo)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : '加载设置失败'));
  }, []);

  const davUrl = `${window.location.origin}${info?.path ?? '/dav/'}`;

  async function copy(label: string, text: string) {
    if (await copyText(text)) {
      setCopied(label);
      window.setTimeout(() => setCopied(null), 2000);
    } else {
      setError('复制失败');
    }
  }

  return (
    <Modal title="设置" onClose={onClose}>
      <h3 className="settings-heading">
        <Settings size={15} /> WebDAV 挂载
      </h3>
      {error && <p className="form-error">{error}</p>}
      {info === null && !error && (
        <div className="guest-center small"><Loader2 className="spin" size={24} /></div>
      )}
      {info && !info.enabled && (
        <p className="muted">WebDAV 未启用（服务器未配置 WebDAV 账号密码）。</p>
      )}
      {info?.enabled && (
        <>
          <p className="muted small-text">
            在 NAS 文件管理器、RaiDrive、rclone、Infuse 等客户端里添加 WebDAV 服务器即可挂载本网盘。
            账号密码与网页登录分开；密码只在生成时显示一次，请保存到密码管理器。
          </p>
          <label className="field">
            <span>服务器地址</span>
            <span className="copy-row">
              <input readOnly value={davUrl} onFocus={(e) => e.target.select()} />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy('url', davUrl)}>
                {copied === 'url' ? <Check size={14} /> : <Copy size={14} />} 复制
              </button>
            </span>
          </label>
          <label className="field">
            <span>账号</span>
            <span className="copy-row">
              <input readOnly value={info.username ?? ''} onFocus={(e) => e.target.select()} />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void copy('user', info.username ?? '')}
              >
                {copied === 'user' ? <Check size={14} /> : <Copy size={14} />} 复制
              </button>
            </span>
          </label>
          {newPassword ? (
            <label className="field">
              <span>新密码（只显示这一次，立即保存）</span>
              <span className="copy-row">
                <input readOnly value={newPassword} onFocus={(e) => e.target.select()} />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void copy('pass', newPassword)}
                >
                  {copied === 'pass' ? <Check size={14} /> : <Copy size={14} />} 复制
                </button>
              </span>
            </label>
          ) : (
            <p className="muted small-text">密码已生成并生效（不在此回显）。忘记或泄露时可重置，旧密码立即失效。</p>
          )}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
            {confirmReset ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await resetWebDavPassword();
                    setNewPassword(r.password);
                    setConfirmReset(false);
                    notify('WebDAV 密码已重置');
                  })
                }
              >
                {busy && <Loader2 className="spin" size={15} />} 确认重置？旧密码立即失效
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmReset(true)}>
                重置 WebDAV 密码
              </button>
            )}
          </div>
        </>
      )}
      <PatSection notify={notify} />
      <InboxSection notify={notify} />
    </Modal>
  );
}

const TEXT_PREVIEW_LIMIT = 1024 * 1024;

export function PreviewModal({ file, onClose }: { file: FileEntry; onClose: () => void }) {
  const kind = fileKind(file.name, file.contentType);
  const url = previewUrl(file.key);
  const isTextual = kind === 'text' || kind === 'code' || kind === 'markdown';
  const [text, setText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTextual) return;
    let alive = true;
    fetch(url, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`预览加载失败（${res.status}）`);
        return res.text();
      })
      .then((t) => {
        if (!alive) return;
        setTruncated(t.length > TEXT_PREVIEW_LIMIT);
        setText(t.slice(0, TEXT_PREVIEW_LIMIT));
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : '预览加载失败');
      });
    return () => {
      alive = false;
    };
  }, [isTextual, url]);

  return (
    <Modal title={file.name} onClose={onClose} wide>
      <div className="preview-meta muted small-text">
        <span>{formatBytes(file.size)}{file.uploaded ? ` · ${formatDate(file.uploaded)}` : ''}</span>
        <a className="btn btn-ghost btn-sm" href={downloadUrl(file.key)}>
          <Download size={14} /> 下载
        </a>
      </div>
      <div className="preview-body">
        {kind === 'image' && <img className="preview-img" src={url} alt={file.name} />}
        {kind === 'pdf' && <iframe className="preview-frame" src={url} title={file.name} />}
        {kind === 'video' && <video className="preview-video" src={url} controls playsInline />}
        {kind === 'audio' && <audio className="preview-audio" src={url} controls />}
        {isTextual &&
          (error ? (
            <p className="form-error">{error}</p>
          ) : text === null ? (
            <div className="guest-center small"><Loader2 className="spin" size={24} /></div>
          ) : kind === 'markdown' ? (
            <div className="markdown-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
          ) : (
            <pre className="preview-pre">{text}</pre>
          ))}
        {truncated && <p className="muted small-text">内容过长，仅显示前 1 MB，完整内容请下载查看。</p>}
        {(kind === 'archive' || kind === 'other') && (
          <div className="guest-center">
            <Eye size={32} className="muted" />
            <p className="muted">该类型暂不支持在线预览</p>
            <a className="btn btn-primary" href={downloadUrl(file.key)}>
              <Download size={16} /> 下载文件
            </a>
          </div>
        )}
      </div>
    </Modal>
  );
}
