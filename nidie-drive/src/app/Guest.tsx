import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  Download,
  File as FileIcon,
  Folder,
  HardDrive,
  Home,
  Loader2,
  Lock,
  Moon,
  Sun,
} from 'lucide-react';
import {
  guestDownloadUrl,
  guestFileUrl,
  guestInfo,
  guestList,
  guestVerify,
  type FileEntry,
  type FolderEntry,
  type GuestInfo,
} from './api';
import { fileKind, formatBytes, kindLabel, remainingText } from './utils';
import { useTheme } from './theme';

export default function Guest({ id }: { id: string }) {
  const { theme, toggle } = useTheme();
  const [info, setInfo] = useState<GuestInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [password, setPassword] = useState('');
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const [prefix, setPrefix] = useState('');
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    guestInfo(id)
      .then((data) => {
        if (alive) setInfo(data);
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(e instanceof Error ? e.message : '链接不存在或已失效');
      });
    return () => {
      alive = false;
    };
  }, [id]);

  const needPassword = !!info?.hasPassword && !verified;
  const canBrowse = !!info?.valid && info.isFolder && !needPassword;

  const loadList = useCallback(
    async (p: string) => {
      setListLoading(true);
      setListError(null);
      try {
        const data = await guestList(id, p);
        setFolders(data.folders ?? []);
        setFiles(data.files ?? []);
        setPrefix(data.prefix ?? p);
      } catch (e) {
        setListError(e instanceof Error ? e.message : '加载失败');
      } finally {
        setListLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    if (canBrowse) void loadList('');
  }, [canBrowse, loadList]);

  async function onVerify(ev: React.FormEvent) {
    ev.preventDefault();
    setVerifying(true);
    setVerifyError(null);
    try {
      await guestVerify(id, password);
      setVerified(true);
    } catch (e) {
      setVerifyError(e instanceof Error ? e.message : '密码错误');
    } finally {
      setVerifying(false);
    }
  }

  const crumbs = prefix ? prefix.replace(/\/$/, '').split('/') : [];
  const remainingDownloads =
    info?.maxDownloads != null ? Math.max(0, info.maxDownloads - info.downloadCount) : null;

  return (
    <div className="guest-page">
      <button className="icon-btn guest-theme" onClick={toggle} aria-label="切换深色/浅色" title="切换主题">
        {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
      </button>

      <div className="guest-card">
        <div className="brand guest-brand">
          <span className="brand-mark"><HardDrive size={20} /></span>
          <span>Nidie Drive</span>
        </div>

        {!info && !loadError && (
          <div className="guest-center">
            <Loader2 className="spin" size={28} />
            <p>正在加载分享…</p>
          </div>
        )}

        {loadError && (
          <div className="guest-center">
            <AlertTriangle size={36} className="warn-icon" />
            <h1>链接不可用</h1>
            <p className="muted">{loadError}</p>
          </div>
        )}

        {info && !info.valid && (
          <div className="guest-center">
            <AlertTriangle size={36} className="warn-icon" />
            <h1>链接已失效</h1>
            <p className="muted">{info.reason || '该分享已过期、被撤销或下载次数已用完。'}</p>
          </div>
        )}

        {info && info.valid && (
          <>
            <div className="guest-file-head">
              <span className="guest-file-icon">
                {info.isFolder ? <Folder size={30} /> : <FileIcon size={30} />}
              </span>
              <div className="guest-file-meta">
                <h1 title={info.name}>{info.name}</h1>
                <p className="muted">
                  {info.isFolder ? '文件夹' : kindLabel(fileKind(info.name))}
                  {!info.isFolder && info.size != null && <> · {formatBytes(info.size)}</>}
                </p>
              </div>
            </div>

            <div className="guest-tags">
              <span className="tag"><Clock size={14} /> {remainingText(info.expiresAt)}</span>
              {remainingDownloads != null && (
                <span className="tag"><Download size={14} /> 剩余下载 {remainingDownloads} 次</span>
              )}
              {info.hasPassword && (
                <span className="tag"><Lock size={14} /> 密码保护</span>
              )}
            </div>

            {needPassword ? (
              <form className="guest-verify" onSubmit={onVerify}>
                <label htmlFor="guest-password">请输入访问密码</label>
                <input
                  id="guest-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="访问密码"
                  autoComplete="off"
                  autoFocus
                />
                {verifyError && <p className="form-error">{verifyError}</p>}
                <button className="btn btn-primary btn-block" type="submit" disabled={verifying || !password}>
                  {verifying ? <Loader2 className="spin" size={16} /> : null}
                  验证并打开
                </button>
              </form>
            ) : !info.isFolder ? (
              <a className="btn btn-primary btn-block guest-download" href={guestDownloadUrl(id)}>
                <Download size={18} /> 下载文件
              </a>
            ) : (
              <div className="guest-browser">
                <nav className="breadcrumbs" aria-label="路径">
                  <button className="crumb" onClick={() => void loadList('')}>
                    <Home size={15} /> {info.name}
                  </button>
                  {crumbs.map((part, i) => {
                    const target = crumbs.slice(0, i + 1).join('/') + '/';
                    return (
                      <span key={target} className="crumb-wrap">
                        <ChevronRight size={14} className="muted" />
                        <button className="crumb" onClick={() => void loadList(target)}>
                          {part}
                        </button>
                      </span>
                    );
                  })}
                </nav>

                {listLoading && (
                  <div className="guest-center small">
                    <Loader2 className="spin" size={22} />
                  </div>
                )}
                {listError && <p className="form-error">{listError}</p>}
                {!listLoading && !listError && folders.length === 0 && files.length === 0 && (
                  <p className="muted guest-empty">这个文件夹是空的</p>
                )}
                <ul className="guest-list">
                  {folders.map((f) => (
                    <li key={f.prefix}>
                      <button className="guest-row" onClick={() => void loadList(f.prefix)}>
                        <Folder size={20} className="folder-icon" />
                        <span className="guest-row-name">{f.name}</span>
                        <ChevronRight size={16} className="muted" />
                      </button>
                    </li>
                  ))}
                  {files.map((f) => (
                    <li key={f.key}>
                      <div className="guest-row static">
                        <FileIcon size={20} className="muted" />
                        <span className="guest-row-name" title={f.name}>
                          {f.name}
                          <small className="muted"> {formatBytes(f.size)}</small>
                        </span>
                        <a
                          className="btn btn-ghost btn-sm"
                          href={guestFileUrl(id, f.key)}
                          aria-label={`下载 ${f.name}`}
                        >
                          <Download size={16} /> 下载
                        </a>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
      <p className="guest-footer muted">由 Nidie Drive 分享</p>
    </div>
  );
}
