#!/usr/bin/env python3
"""One-off CLIP re-filter for the Weibo queue.

The queue folders downloaded before CLIP was wired in (2026-12-04 18:34-18:35)
only passed sharpness/dimension checks. This pass runs the same _clip_filter
from run_search.py over every queued image, deletes the ones that fail, and
removes folders left empty, so the drip never pushes them.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from run_search import _clip_filter, MEDIA


def main():
    folders = sorted(
        d for d in os.listdir(MEDIA) if os.path.isdir(os.path.join(MEDIA, d))
    )
    total_imgs = 0
    removed_imgs = 0
    removed_notes = 0
    for folder in folders:
        fpath = os.path.join(MEDIA, folder)
        imgs = sorted(
            os.path.join(fpath, f)
            for f in os.listdir(fpath)
            if f.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))
        )
        if not imgs:
            continue
        total_imgs += len(imgs)
        ok = _clip_filter(imgs)
        for fp in imgs:
            if fp not in ok:
                try:
                    os.remove(fp)
                    removed_imgs += 1
                except Exception:
                    pass
        remaining = [
            f
            for f in os.listdir(fpath)
            if f.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))
        ]
        if not remaining:
            try:
                os.rmdir(fpath)
                removed_notes += 1
                print(f"  删除空笔记 {folder}", flush=True)
            except Exception:
                pass
        else:
            print(f"  {folder}: 保留 {len(remaining)} 张", flush=True)
    print(
        f"REFILTER_OK: {len(folders)} 条笔记，{total_imgs} 张图，"
        f"删除 {removed_imgs} 张，清空 {removed_notes} 条笔记",
        flush=True,
    )


if __name__ == "__main__":
    main()
