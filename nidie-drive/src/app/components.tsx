import { useEffect, type ReactNode } from 'react';
import {
  File as FileIconBase,
  FileArchive,
  FileCode,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
  Music,
  X,
} from 'lucide-react';
import type { FileEntry, FolderEntry } from './api';
import { fileKind } from './utils';

/** 文件夹与文件统一成一个条目：文件夹的 key 即其 prefix（带尾斜杠） */
export interface Entry {
  isFolder: boolean;
  name: string;
  key: string;
  size?: number;
  uploaded?: string;
  contentType?: string;
}

export const folderToEntry = (f: FolderEntry): Entry => ({ isFolder: true, name: f.name, key: f.prefix });
export const fileToEntry = (f: FileEntry): Entry => ({
  isFolder: false,
  name: f.name,
  key: f.key,
  size: f.size,
  uploaded: f.uploaded,
  contentType: f.contentType,
});
export const entryToFile = (e: Entry): FileEntry => ({
  key: e.key,
  name: e.name,
  size: e.size ?? 0,
  uploaded: e.uploaded ?? '',
  contentType: e.contentType,
});

export function EntryIcon({ entry, size = 22 }: { entry: Entry; size?: number }) {
  if (entry.isFolder) return <Folder size={size} className="entry-icon folder-icon" />;
  const kind = fileKind(entry.name, entry.contentType);
  const cls = `entry-icon kind-${kind}`;
  switch (kind) {
    case 'image':
      return <ImageIcon size={size} className={cls} />;
    case 'video':
      return <Film size={size} className={cls} />;
    case 'audio':
      return <Music size={size} className={cls} />;
    case 'archive':
      return <FileArchive size={size} className={cls} />;
    case 'code':
      return <FileCode size={size} className={cls} />;
    case 'pdf':
    case 'markdown':
    case 'text':
      return <FileText size={size} className={cls} />;
    default:
      return <FileIconBase size={size} className={cls} />;
  }
}

export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
