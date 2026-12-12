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
  guestPreviewUrl,
  guestFilePreviewUrl,
  pickupLookup,
  guestFileUrl,
  guestThumbUrl,
  guestZipUrl,
  guestInfo,
  guestList,
  guestVerify,
  type FileEntry,
  type FolderEntry,
  type GuestInfo,
} from './api';
import { copyText, fileKind, formatBytes, kindLabel, remainingText } from './utils';

/** Thumbnail with graceful fallback to the file icon (404 = no thumb). */
function GuestThumb({ id, path, name }: { id: string; path: string; name: string }) {
  const [failed, setFailed] = useState(false);
  if (failed || fileKind(name) !== 'image') return <FileIcon size={20} className="muted" />;
  return (
    <img
      className="guest-thumb"
      src={guestThumbUrl(id, path)}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}
import { useTheme } from './theme';

/** Inline preview for shared image/audio/video (Range streaming, no download count). */
function MediaPreview({ name, src }: { name: string; src: string }) {
  const [failed, setFailed] = useState(false);
  const kind = fileKind(name);
  if (failed || (kind !== 'image' && kind !== 'audio' && kind !== 'video')) return null;
  return (
    <div className="guest-preview">
      {kind === 'image' && (
        <img className="guest-preview-img" src={src} alt={name} onError={() => setFailed(true)} />
      )}
      {kind === 'audio' && (
        <audio className="guest-preview-audio" src={src} controls preload="metadata" onError={() => setFailed(true)} />
      )}
      {kind === 'video' && (
        <video className="guest-preview-video" src={src} controls preload="metadata" playsInline onError={() => setFailed(true)} />
      )}
    </div>
  );
}

export default function Guest({ id }: { id: string }) {
  const { theme, toggle } = useTheme();
  const [info, setInfo] = useState<GuestInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [password, setPassword] = useState('');
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [prefix, setPrefix] = useState('');
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);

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

  const isText = info?.kind === 'text';
  useEffect(() => {
    if (!info?.valid || !isText || needPassword || textContent !== null) return;
    let alive = true;
    fetch(`/s/${encodeURIComponent(id)}/text?preview=1`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`文本加载失败（${res.status}）`);
        return res.text();
      })
      .then((t) => alive && setTextContent(t))
      .catch((e: unknown) => alive && setTextError(e instanceof Error ? e.message : '文本加载失败'));
    return () => {
      alive = false;
    };
  }, [id, info?.valid, isText, needPassword, textContent]);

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
                  {info.isFolder ? '文件夹' : isText ? '文本快传' : kindLabel(fileKind(info.name))}
                  {!info.isFolder && !isText && info.size != null && <> · {formatBytes(info.size)}</>}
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
            ) : isText ? (
              <div className="guest-text">
                {textError && <p className="form-error">{textError}</p>}
                {textContent === null && !textError && (
                  <div className="guest-center small"><Loader2 className="spin" size={22} /></div>
                )}
                {textContent !== null && (
                  <>
                    <pre className="preview-pre guest-text-pre">{textContent}</pre>
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={() => void copyText(textContent)}
                    >
                      <Download size={16} /> 复制文本
                    </button>
                  </>
                )}
              </div>
            ) : !info.isFolder ? (
              <>
              <MediaPreview name={info.name} src={guestPreviewUrl(id)} />
              <a className="btn btn-primary btn-block guest-download" href={guestDownloadUrl(id)} download={info.name}>
                <Download size={18} /> 下载文件
              </a>
              {(info.size ?? 0) > 50 * 1024 * 1024 && (
                <button type="button" className="btn btn-block"
                  onClick={() => void copyText(new URL(guestDownloadUrl(id), window.location.origin).href)}>
                  复制下载直链（支持 IDM / Aria2 多线程加速）
                </button>
              )}
              </>
            ) : (
              <div className="guest-browser">
                <a className="btn btn-primary btn-block guest-download" href={guestZipUrl(id, prefix)} download>
                  <Download size={18} /> 全部下载（ZIP 打包）
                </a>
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
                        <GuestThumb id={id} path={f.key} name={f.name} />
                        <span className="guest-row-name" title={f.name}>
                          {f.name}
                          <small className="muted"> {formatBytes(f.size)}</small>
                        </span>
                        {['image', 'audio', 'video'].includes(fileKind(f.name)) && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setPreviewKey(previewKey === f.key ? null : f.key)}
                          >
                            {previewKey === f.key ? '收起' : '预览'}
                          </button>
                        )}
                        <a
                          className="btn btn-ghost btn-sm"
                          href={guestFileUrl(id, f.key)}
                          download={f.name}
                          aria-label={`下载 ${f.name}`}
                        >
                          <Download size={16} /> 下载
                        </a>
                      </div>
                      {previewKey === f.key && (
                        <MediaPreview name={f.name} src={guestFilePreviewUrl(id, f.key)} />
                      )}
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


/** Pickup-code landing page (/s/code/:code): resolve, then open the share. */
export function PickupPage({ code }: { code: string }) {
  const { theme, toggle } = useTheme();
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    pickupLookup(code)
      .then((info) => {
        if (!alive) return;
        setName(info.name);
        window.location.replace(info.path);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : '取件码不存在或已过期');
      });
    return () => {
      alive = false;
    };
  }, [code]);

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
        {error ? (
          <div className="guest-center">
            <AlertTriangle size={36} className="warn-icon" />
            <h1>取件失败</h1>
            <p className="muted">{error}</p>
            <a className="btn btn-ghost" href="/">返回首页重新输入</a>
          </div>
        ) : (
          <div className="guest-center">
            <Loader2 className="spin" size={28} />
            <p>{name ? `正在打开「${name}」…` : '正在核对取件码…'}</p>
          </div>
        )}
      </div>
      <p className="guest-footer muted">由 Nidie Drive 分享</p>
    </div>
  );
}
