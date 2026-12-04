# -*- coding: utf-8 -*-
"""按笔记成组推到 Telegram：一个笔记 = 一条消息（相册，最多10张）。
推成功后立刻删除本地图片文件，不留缓存。
已推过的笔记记在 .pushed.json，下次跳过。
用法: python push_to_tg.py [一次推几个笔记，默认全部] [每组间隔秒，默认3]
"""
import json
import os
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, r"D:\xhs\deps")

import requests

BASE = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(BASE, "datas", "media_datas")
CFG = os.path.join(BASE, "tg_config.json")
STATE = os.path.join(BASE, ".pushed.json")

with open(CFG, encoding="utf-8") as f:
    cfg = json.load(f)
TOKEN = cfg.get("token", "")
CHAT_ID = cfg["chat_id"]
RELAY_URL = cfg.get("relay_url", "")
PUSH_KEY = cfg.get("push_key", "")

sent = set()
if os.path.exists(STATE):
    try:
        sent = set(json.load(open(STATE, encoding="utf-8")))
    except Exception:
        sent = set()

def note_folders():
    """找到所有含图片的最里层文件夹（一个文件夹=一个笔记）。"""
    out = []
    if not os.path.isdir(MEDIA):
        return out
    for root, _dirs, files in os.walk(MEDIA):
        imgs = sorted(
            os.path.join(root, n) for n in files
            if n.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))
        )
        if not imgs:
            continue
        if root in sent:
            continue
        if all(p in sent for p in imgs):
            continue
        out.append((root, imgs))
    return sorted(out)

def send_album(folder, imgs):
    """一个笔记发成一个相册；超过10张分多组。返回成功张数。"""
    author = os.path.basename(os.path.dirname(folder)).split("_")[0]
    if not author or author == os.path.basename(folder):
        author = os.path.basename(folder).split("_")[0]
    total_ok = 0
    for start in range(0, len(imgs), 10):
        chunk = imgs[start:start + 10]
        files = {}
        media = []
        fps = []
        for i, path in enumerate(chunk):
            key = f"p{i}"
            fp = open(path, "rb")
            fps.append(fp)
            files[key] = (os.path.basename(path), fp)
            item = {"type": "photo", "media": f"attach://{key}"}
            if start == 0 and i == 0:
                item["caption"] = author
            media.append(item)
        try:
            url = RELAY_URL if RELAY_URL else f"https://api.telegram.org/bot{TOKEN}/sendMediaGroup"
            headers = {"X-Push-Key": PUSH_KEY} if PUSH_KEY else {}
            r = requests.post(
                url,
                data={"chat_id": CHAT_ID, "media": json.dumps(media)},
                files=files,
                headers=headers,
                timeout=60,
            )
            j = r.json()
            if j.get("ok"):
                total_ok += len(chunk)
            else:
                print(f"  FAIL {folder}: {j}", flush=True)
                if j.get("error_code") == 429:
                    wait = j.get("parameters", {}).get("retry_after", 30)
                    print(f"  限流，等 {wait}s", flush=True)
                    time.sleep(wait + 1)
        except Exception as e:
            print(f"  ERR {folder}: {e}", flush=True)
        finally:
            for fp in fps:
                try:
                    fp.close()
                except Exception:
                    pass
        time.sleep(1)
    return total_ok

def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    gap = float(sys.argv[2]) if len(sys.argv) > 2 else 3
    notes = note_folders()
    if limit:
        notes = notes[:limit]
    print(f"待推 {len(notes)} 个笔记", flush=True)
    done_notes = 0
    done_imgs = 0
    for idx, (folder, imgs) in enumerate(notes, 1):
        print(f"[{idx}/{len(notes)}] {os.path.basename(folder)} ({len(imgs)}张)", flush=True)
        ok = send_album(folder, imgs)
        if ok == len(imgs):
            for p in imgs:
                try:
                    os.remove(p)
                except Exception:
                    pass
            try:
                if not os.listdir(folder):
                    os.rmdir(folder)
            except Exception:
                pass
            sent.add(folder)
            for p in imgs:
                sent.add(p)
            done_notes += 1
            done_imgs += ok
            print(f"  已推并清理 {ok} 张", flush=True)
        else:
            print(f"  只成功 {ok}/{len(imgs)}，本地文件保留", flush=True)
        json.dump(sorted(sent), open(STATE, "w", encoding="utf-8"))
        if idx < len(notes):
            time.sleep(gap)
    print(f"完成：{done_notes} 个笔记，{done_imgs} 张", flush=True)

if __name__ == "__main__":
    main()
