# -*- coding: utf-8 -*-
"""按笔记成组推到 Telegram：一个笔记 = 一条消息（相册，最多10张）。
推成功后立刻删除本地图片文件，不留缓存。
已推过的笔记记在 .pushed.json，下次跳过。
用法: python push_to_tg.py [一次推几个笔记，默认全部] [每组间隔秒，默认3]

防重推（2026-12-04 用户要求：已推过的照片永不重推）：
1. 路径去重（.pushed.json）：记下已推笔记的文件夹和图片路径，下次跳过。
2. 内容去重（dHash，.pushed_hashes.json）：按图片内容算 64 位指纹，
   同一张图（即使重新压缩/改尺寸）汉明距离 ≤5 即判为重复。
   兜底场景：同一张图被重新下载到不同文件夹、或 .pushed.json 损坏/丢失。
3. 先记后删：发出成功后，先把路径和指纹原子写入状态文件，再删本地图片。
   即使删文件时进程被杀，下次也不会重推（只会留下孤儿文件，不会重复推送）。
   状态文件原子写：先写临时文件再改名，避免中途被杀导致文件损坏。
"""
import json
import os
import re
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, r"D:\xhs\deps")

import requests

try:
    from PIL import Image
except Exception:
    Image = None

BASE = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(BASE, "datas", "media_datas")
CFG = os.path.join(BASE, "tg_config.json")
STATE = os.path.join(BASE, ".pushed.json")
HASH_STATE = os.path.join(BASE, ".pushed_hashes.json")
# 三线共享指纹（2026-12-11）：小红书/微博/秀人同在服务器家目录下，
# 共享同一 union 文件，防同一图从不同平台各推一次；组内互查见 main。
SHARED_HASH_STATE = os.environ.get(
    "SHARED_HASH_STATE",
    os.path.join(os.path.dirname(BASE), ".shared_pushed_hashes.json"))
_SIBLING_HASH_STATES = [
    os.path.join(os.path.dirname(BASE), d, ".pushed_hashes.json")
    for d in ("spider_xhs", "weibo", "xiuren")]
HASH_MAX = 50000  # 指纹上限，约 149 天的量；超了删最旧的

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

# 指纹按写入顺序存 list（用于裁剪），另建 set 用于快速查重
hash_list = []
if os.path.exists(HASH_STATE):
    try:
        hash_list = [int(x) for x in json.load(open(HASH_STATE, encoding="utf-8"))]
    except Exception:
        hash_list = []
sent_hashes = set(hash_list)


def _read_hash_file(path):
    try:
        return [int(x) for x in json.load(open(path, encoding="utf-8"))]
    except Exception:
        return []


def _refresh_hashes():
    """并入共享文件 + 另两线的指纹（历史存量靠兄弟文件，之后靠共享文件）。"""
    for path in [SHARED_HASH_STATE] + _SIBLING_HASH_STATES:
        if os.path.abspath(path) != os.path.abspath(HASH_STATE):
            sent_hashes.update(_read_hash_file(path))


def _save_shared_hashes(new_hashes):
    """新指纹追加进三线共享文件：文件锁串行化 + 原子写，失败不阻断推送
    （本线 .pushed_hashes.json 已保存，另两线刷新时会读到）。"""
    new_hashes = [h for h in new_hashes if h is not None]
    if not new_hashes:
        return
    try:
        lock_fp = open(SHARED_HASH_STATE + ".lock", "a+")
        try:
            try:
                import fcntl
                fcntl.flock(lock_fp, fcntl.LOCK_EX)
            except Exception:
                pass
            cur = _read_hash_file(SHARED_HASH_STATE)
            seen = set(cur)
            merged = cur + [h for h in new_hashes if h not in seen]
            tmp = SHARED_HASH_STATE + f".tmp{os.getpid()}"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(merged[-HASH_MAX:], f)
            os.replace(tmp, SHARED_HASH_STATE)
        finally:
            lock_fp.close()
    except Exception as e:
        print(f"  共享指纹写入失败（不阻断）: {e}", flush=True)


_refresh_hashes()


def _dhash(path):
    """64 位 dHash（纯 PIL）。失败返回 None（此时不拦这张图，靠路径去重兜底）。"""
    if Image is None:
        return None
    try:
        im = Image.open(path).convert("L").resize((9, 8), Image.LANCZOS)
        px = list(im.get_flattened_data())
        bits = 0
        for y in range(8):
            for x in range(8):
                bits = (bits << 1) | (1 if px[y * 9 + x] > px[y * 9 + x + 1] else 0)
        return bits
    except Exception:
        return None


def _is_text_card(path):
    """纯文字卡片启发式（2026-12-08 漏推修复）：大面积单一纯色底 + 少量文字。
    实测分离度极大：白/米白底大字图 浅色像素占比>=0.97、主色占比>=0.96；
    正常照片样本 浅色占比<=0.16、主色占比<=0.17。阈值取中间偏保守，
    不误杀正常照片（含白底棚拍：人物占画面，主色占比远低于 0.75）。"""
    try:
        from PIL import Image
        from collections import Counter
        im = Image.open(path).convert("RGB")
        im.thumbnail((256, 256))
        px = list(im.get_flattened_data())
        n = len(px)
        if not n:
            return False
        light = sum(1 for r, g, b in px if r >= 235 and g >= 235 and b >= 235) / n
        dom = Counter((r // 16, g // 16, b // 16) for r, g, b in px).most_common(1)[0][1] / n
        return (light >= 0.85 and dom >= 0.75) or dom >= 0.90
    except Exception:
        return False


def _ham(a, b):
    return bin(a ^ b).count("1")


def _is_dup_hash(h, extra=()):
    if h is None:
        return False
    return (any(_ham(h, s) <= 5 for s in sent_hashes)
            or any(_ham(h, s) <= 5 for s in extra))


def _save_state():
    """原子写两个状态文件：先写临时文件再改名。"""
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(sorted(sent), f)
    os.replace(tmp, STATE)
    tmp2 = HASH_STATE + ".tmp"
    with open(tmp2, "w", encoding="utf-8") as f:
        json.dump(hash_list[-HASH_MAX:], f)
    os.replace(tmp2, HASH_STATE)



# ---- 未成年标题拦截（2026-12-10 四岁女童漏推修复）----
_MINOR_WORDS = ["女童","男童","幼儿","幼童","儿童","宝宝","萌娃","萝莉","小女孩","小男孩",
                "童装","亲子装","校服","JK","学生","少女","未成年","小学","初中","高中",
                "teen","小学生","中学生","幼女","童模","儿童模特"]
_CN_NUM = {"一":1,"二":2,"两":2,"三":3,"四":4,"五":5,"六":6,"七":7,"八":8,"九":9}
def _cn_age(s):
    if s == "十": return 10
    if "十" in s:
        a, _, b = s.partition("十")
        return (_CN_NUM.get(a,1) if a else 1)*10 + (_CN_NUM.get(b,0) if b else 0)
    return _CN_NUM.get(s)
def _minor_title_blocked(title):
    t = str(title or "")
    low = t.lower()
    if any(w.lower() in low for w in _MINOR_WORDS):
        return True
    for m in re.finditer(r"(\d{1,2})\s*岁", t):
        if int(m.group(1)) < 18:
            return True
    for m in re.finditer(r"([一二两三四五六七八九十]{1,3})岁", t):
        age = _cn_age(m.group(1))
        if age is not None and age < 18:
            return True
    return False

def note_folders():
    """找到所有含图片的最里层文件夹（一个文件夹=一个笔记）。"""
    out = []
    if not os.path.isdir(MEDIA):
        return out
    for root, _dirs, files in os.walk(MEDIA):
        # 跳过临时/隐藏文件夹：CLIP 拒掉的图暂存在 .tmp_* 里，绝不能推出去
        _dirs[:] = [d for d in _dirs if not d.startswith(".")]
        if os.path.basename(root).startswith("."):
            continue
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



def _send_fp(path, chunk_bytes):
    """大相册发送前内存压缩（2026-12-11）：服务器上行 3Mbps，39MB 相册
    在 60s timeout 内发不完会反复堵队首。整组 >8MB 时把 >800KB 的图
    压到最长边 1920 / JPEG q82（Telegram 本就会再压，观感损失可忽略）；
    单图 >9.5MB 必压（TG photo 上限 10MB）。原文件不动，dHash 不受影响。
    返回 (fileobj, filename)。失败回退原文件。"""
    try:
        size = os.path.getsize(path)
        if size <= 800_000 or (chunk_bytes <= 8_000_000 and size <= 9_500_000):
            return open(path, "rb"), os.path.basename(path)
        import io
        from PIL import Image
        im = Image.open(path).convert("RGB")
        im.thumbnail((1920, 1920), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=82, optimize=True)
        data = buf.getvalue()
        if len(data) >= size:
            return open(path, "rb"), os.path.basename(path)
        print(f"    压缩发送 {os.path.basename(path)} {size//1024}KB->{len(data)//1024}KB", flush=True)
        return io.BytesIO(data), os.path.splitext(os.path.basename(path))[0] + ".jpg"
    except Exception:
        return open(path, "rb"), os.path.basename(path)

SECOND_CHAT_ID = cfg.get("second_chat_id", -1005883484576)  # public channel t.me/mingyuetuji (2026-12-16 dual push)

def _send_second(chunk, media, chunk_bytes):
    """Mirror a successful primary album to the public channel.
    Failure only logs; dedup state is driven by primary success only."""
    if not SECOND_CHAT_ID or str(SECOND_CHAT_ID) == str(CHAT_ID):
        return
    files = {}
    fps = []
    try:
        for i, path in enumerate(chunk):
            if not os.path.exists(path):
                continue
            fp, send_name = _send_fp(path, chunk_bytes)
            fps.append(fp)
            files[f"p{i}"] = (send_name, fp)
        if not files:
            return
        url = RELAY_URL if RELAY_URL else f"https://api.telegram.org/bot{TOKEN}/sendMediaGroup"
        headers = {"X-Push-Key": PUSH_KEY} if PUSH_KEY else {}
        r = requests.post(url, data={"chat_id": SECOND_CHAT_ID, "media": json.dumps(media)},
                          files=files, headers=headers, timeout=60)
        j = r.json()
        if j.get("ok"):
            _mids = [m.get("message_id") for m in (j.get("result") or []) if isinstance(m, dict)]
            print(f"    SECOND_MSG_IDS {_mids}", flush=True)
        else:
            print(f"  SECOND_FAIL {j}", flush=True)
    except Exception as e:
        print(f"  SECOND_ERR {e}", flush=True)
    finally:
        for fp in fps:
            try:
                fp.close()
            except Exception:
                pass

def send_album(folder, imgs, _retry=0):
    """一个笔记发成一个相册；超过10张分多组。返回成功张数。"""
    author = os.path.basename(os.path.dirname(folder)).split("_")[0]
    if not author or author == os.path.basename(folder):
        author = os.path.basename(folder).split("_")[0]
    total_ok = 0
    for start in range(0, len(imgs), 10):
        chunk = imgs[start:start + 10]
        chunk_bytes = sum(os.path.getsize(x) for x in chunk if os.path.exists(x))
        files = {}
        media = []
        fps = []
        for i, path in enumerate(chunk):
            if not os.path.exists(path):
                print(f"    跳过缺失文件 {os.path.basename(path)}", flush=True)
                continue
            key = f"p{i}"
            fp, send_name = _send_fp(path, chunk_bytes)
            fps.append(fp)
            files[key] = (send_name, fp)
            item = {"type": "photo", "media": f"attach://{key}"}
            if start == 0 and i == 0:
                item["caption"] = author
            media.append(item)
        if not media:
            print("    本组图片全部缺失，跳过", flush=True)
            for fp in fps:
                fp.close()
            continue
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
                _mids=[m.get("message_id") for m in (j.get("result") or []) if isinstance(m,dict)]
                print(f"    MSG_IDS {_mids} {os.path.basename(folder)[:40]}", flush=True)
                _send_second(chunk, media, chunk_bytes)
            else:
                print(f"  FAIL {folder}: {j}", flush=True)
                if j.get("error_code") == 429:
                    wait = j.get("parameters", {}).get("retry_after", 30)
                    print(f"  限流，等 {wait}s", flush=True)
                    time.sleep(wait + 1)
                    if _retry < 3:
                        total_ok += send_album(folder, chunk, _retry + 1)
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


def _cleanup_folder(folder):
    try:
        if not os.listdir(folder):
            os.rmdir(folder)
    except Exception:
        pass


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    gap = float(sys.argv[2]) if len(sys.argv) > 2 else 3
    notes = note_folders()
    if not notes:
        return  # 空队列静默，减少空推日志噪音
    if limit:
        eff = limit + 1 if len(notes) >= 8 else limit  # 积压>=8 本轮多推1条
        notes = notes[:eff]
    print(f"待推 {len(notes)} 个笔记", flush=True)
    done_notes = 0
    done_imgs = 0
    skipped_dup = 0
    for idx, (folder, imgs) in enumerate(notes, 1):
        if _minor_title_blocked(os.path.basename(folder)) or _minor_title_blocked(os.path.basename(os.path.dirname(folder))):
            print(f"[{idx}/{len(notes)}] 拦下未成年标题 {os.path.basename(folder)[:40]}，不推并清理", flush=True)
            sent.add(folder)
            for p in imgs:
                sent.add(p)
                try:
                    os.remove(p)
                except Exception:
                    pass
            _save_state()
            _cleanup_folder(folder)
            continue
        # 内容去重：先算每张图的指纹，跳过已推过的
        _refresh_hashes()  # 另两线刚推的也算数
        fresh = []
        group_hashes = []  # 组内互查：同组连拍近似图只推第一张
        for p in imgs:
            if _is_text_card(p):
                # 推送端兜底（2026-12-08）：纯文字图绝不推出，删文件并记录防重扫
                print(f"    拦下纯文字图 {os.path.basename(p)}，不推", flush=True)
                sent.add(p)
                try:
                    os.remove(p)
                except Exception:
                    pass
                continue
            h = _dhash(p)
            if _is_dup_hash(h, group_hashes):
                skipped_dup += 1
                continue
            if h is not None:
                group_hashes.append(h)
            fresh.append((p, h))
        if not fresh:
            # 整条笔记的图都推过：记下路径防下次再扫，删掉本地文件
            sent.add(folder)
            for p in imgs:
                sent.add(p)
            _save_state()
            for p in imgs:
                try:
                    os.remove(p)
                except Exception:
                    pass
            _cleanup_folder(folder)
            print(f"[{idx}/{len(notes)}] {os.path.basename(folder)} 全是已推过的图，跳过", flush=True)
            continue
        send_paths = [p for p, h in fresh]
        print(f"[{idx}/{len(notes)}] {os.path.basename(folder)} ({len(send_paths)}张" +
              (f"，跳过 {len(imgs) - len(send_paths)} 张重复" if len(send_paths) < len(imgs) else "") + ")", flush=True)
        ok = send_album(folder, send_paths)
        if ok == len(send_paths):
            # 先记下来再删文件：即使删文件时被杀，下次也不会重推
            sent.add(folder)
            for p in imgs:
                sent.add(p)
            new_hashes = []
            for p, h in fresh:
                if h is not None and h not in sent_hashes:
                    sent_hashes.add(h)
                    hash_list.append(h)
                    new_hashes.append(h)
            _save_state()
            _save_shared_hashes(new_hashes)
            for p in send_paths:
                try:
                    os.remove(p)
                except Exception:
                    pass
            # 被跳过的重复图也删掉（它们已经在群里了，不用留）
            for p in imgs:
                if p not in send_paths:
                    try:
                        os.remove(p)
                    except Exception:
                        pass
            _cleanup_folder(folder)
            done_notes += 1
            done_imgs += ok
            print(f"  已推并清理 {ok} 张", flush=True)
        else:
            print(f"  只成功 {ok}/{len(send_paths)}，本地文件保留", flush=True)
            _save_state()
        if idx < len(notes):
            time.sleep(gap)
    print(f"完成：{done_notes} 个笔记，{done_imgs} 张，跳过重复图 {skipped_dup} 张", flush=True)


if __name__ == "__main__":
    main()
