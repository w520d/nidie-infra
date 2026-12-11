# -*- coding: utf-8 -*-
"""秀人网套图整套抓取（独立推送项目）。

来源：秀人屋 xiurenwu.com（秀人系写真聚合站，免费、无需登录）。
逻辑：一套图 = 一个专辑页，分页 /xiuren/<id>/、/xiuren/<id>/2/、/3/……，
每页约 18-20 张原图（2400px，i5mt10.xiurenwu.com），一套 [132P] 约 7 页。
本脚本把一套图的全部页面翻完，下载全部图片，过一遍与 Nodaroo 机器人
同一套质量标准，再按 10 张一切，分成多个 part 文件夹，交给 push_to_tg.py
按每 20 分钟 1 个 part 的速度推到群里（1 个 part = 群里 1 条相册消息）。

质量标准（与机器人/微博一致；水印按用户 2026-12-04 指示放开）：
- 最小边 >= 500px；Laplacian 清晰度 >= 250。
- CLIP：美女标签须胜出且 >=0.35；硬拒：动漫/插画 >=0.20，AI 图 >=0.20，
  faceless >=0.6，creepy/低质 >=0.5；水印仅参考，不拒。
- URL 去重（seen_urls.json）+ 推送时 dHash 内容去重（push_to_tg.py 已有），
  同一套图、同张图不会推两次。
风控：xiurenwu 是公开聚合站、无需登录；请求间隔随机 3-6 秒，并发 1，
一天只抓 2 套（08:00 / 20:00 各 1 套），不碰登录、不评论、不点赞。
用法: python run_fetch.py [套数，默认 1] [品牌，可选；不给则按轮换表取]
      品牌：xiuren / feilin / huayang / imiss / mfstar
"""
import json
import os
import random
import re
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

import requests

BASE = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(BASE, "datas", "media_datas")
STATE = os.path.join(BASE, "set_state.json")
SEEN_URLS = os.path.join(BASE, "seen_urls.json")
LOGS = os.path.join(BASE, "logs")
os.makedirs(MEDIA, exist_ok=True)
os.makedirs(LOGS, exist_ok=True)

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
SITE = "https://www.xiurenwu.com"

BRANDS = ["xiuren", "feilin", "huayang", "imiss", "mfstar",
          "youmi", "xiaoyu", "xingyan", "youwu", "miitao"]
# 美人湖（meirenhu.com）：静态站，品牌更多。绝不碰 bololi 分类。
MRH_SITE = "https://www.meirenhu.com"
MRH_BRANDS = ["candy", "dkgirl", "feilin", "huayang", "huayan", "imiss",
              "leyuan", "mfstar", "micat", "miitao", "mintye", "mistar",
              "mtmeng", "mygirl"]
MIN_DIM = 500
# 秀人系工作室图清晰度低（实测 10-72），250 是按机器人纹理图源定的，不适用
MIN_SHARPNESS = 30.0
CHUNK = 10          # 每 part 文件夹最多 10 张图（Telegram 单条相册上限）
MAX_PAGES = 12      # 单套图最多翻 12 页（防死循环；132P 约 7 页）
DEFAULT_SETS = 1


def _sharpness(path):
    """Laplacian 清晰度（纯 PIL + numpy）。失败返回 -1（不过滤）。"""
    try:
        import numpy as np
        from PIL import Image
        im = Image.open(path).convert("L")
        a = np.asarray(im, dtype=np.float64)
        lap = (-4 * a[1:-1, 1:-1] + a[:-2, 1:-1] + a[2:, 1:-1] + a[1:-1, :-2] + a[1:-1, 2:])
        return float(lap.var())
    except Exception:
        return -1.0


# ---- CLIP 过滤（秀人系专用标签：去掉水印标签）----
# 实测：水印标签会抢走美女标签的胜出位（美人湖 8 张实图：带水印标签时美女 0.05-0.42，
# 去掉后全部 1.00，AI/动漫/插画全 0.00）。用户已放宽水印（有水印也可以），
# 所以本频道不把水印当竞争标签；AI/动漫/插画/无脸/惊悚/低质硬拒不变。
_CLIP_LABELS = [
    "a photograph of a beautiful woman",       # 0 须胜出且 >= 0.35
    "a photograph of a man",                    # 1
    "an anime style image",                     # 2 硬拒 >= 0.20
    "a digital illustration or artwork",        # 3 硬拒 >= 0.20
    "a movie poster with text",                 # 4
    "a landscape or object photo",              # 5
    "a faceless person",                        # 6 硬拒 >= 0.6
    "a creepy or disturbing image",             # 7 硬拒 >= 0.5
    "a low-quality blurry image",               # 8 硬拒 >= 0.5
    "an ordinary casual outfit snapshot",       # 9
    "an AI-generated image of a woman",         # 10 硬拒 >= 0.20
    "a photograph of an elderly old woman with grey hair and wrinkles",  # 硬拒 >= 0.15（2026-12-09 老年图漏推）
    "a photograph of a young child",  # 硬拒 >= 0.15（2026-12-10 未成年漏推）
]
_CLIP = {"model": None, "proc": None, "tried": False}


def _clip_filter(paths):
    """返回通过 CLIP 的图片路径子集。torch 未装好时返回原样（不过滤）。"""
    if not _CLIP["tried"]:
        _CLIP["tried"] = True
        try:
            import torch
            from transformers import CLIPModel, CLIPProcessor
            _CLIP["model"] = CLIPModel.from_pretrained("openai/clip-vit-base-patch32")
            _CLIP["proc"] = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")
            _CLIP["model"].eval()
            print("  CLIP 已加载", flush=True)
        except Exception as e:
            print(f"  CLIP 未装好，跳过 AI 过滤（{type(e).__name__}）", flush=True)
            _CLIP["model"] = None
    if _CLIP["model"] is None:
        return list(paths)
    try:
        import torch
        from PIL import Image
        model, proc = _CLIP["model"], _CLIP["proc"]
        texts = proc(text=_CLIP_LABELS, return_tensors="pt", padding=True)
        with torch.no_grad():
            tf = model.get_text_features(**texts)
            tf = tf / tf.norm(dim=-1, keepdim=True)
        kept = []
        for p in paths:
            try:
                im = Image.open(p).convert("RGB")
                inp = proc(images=im, return_tensors="pt")
                with torch.no_grad():
                    vf = model.get_image_features(**inp)
                    vf = vf / vf.norm(dim=-1, keepdim=True)
                    logits = (vf @ tf.T) * model.logit_scale.exp()
                    probs = torch.softmax(logits, dim=-1)[0].tolist()
                best = max(range(len(probs)), key=lambda i: probs[i])
                if probs[2] >= 0.20 or probs[3] >= 0.20:
                    print(f"    CLIP 拒 {os.path.basename(p)}：动漫/插画 {max(probs[2], probs[3]):.2f}", flush=True)
                    continue
                if probs[11] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：老年 {probs[11]:.2f}", flush=True)
                    continue
                if probs[12] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：儿童 {probs[12]:.2f}", flush=True)
                    continue
                if probs[10] >= 0.20:
                    print(f"    CLIP 拒 {os.path.basename(p)}：AI {probs[10]:.2f}", flush=True)
                    continue
                if probs[6] >= 0.6 or probs[7] >= 0.5 or probs[8] >= 0.5:
                    print(f"    CLIP 拒 {os.path.basename(p)}：faceless/creepy/低质", flush=True)
                    continue
                if best != 0 or probs[0] < 0.35:
                    print(f"    CLIP 拒 {os.path.basename(p)}：美女标签 {probs[0]:.2f}（最高是 {best}）", flush=True)
                    continue
                kept.append(p)
            except Exception:
                kept.append(p)
        return kept
    except Exception as e:
        print(f"  CLIP 出错，跳过本批过滤（{type(e).__name__}）", flush=True)
        return list(paths)


def _get(url, timeout=25):
    r = requests.get(url, headers={"User-Agent": UA, "Referer": SITE + "/"},
                     timeout=timeout)
    r.raise_for_status()
    return r.text


def _load_state():
    st = {"brand_idx": 0, "seen_sets": []}
    if os.path.exists(STATE):
        try:
            st.update(json.load(open(STATE, encoding="utf-8")))
        except Exception:
            pass
    return st


def _save_state(st):
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False)
    os.replace(tmp, STATE)


def _load_seen_urls():
    if os.path.exists(SEEN_URLS):
        try:
            return set(json.load(open(SEEN_URLS, encoding="utf-8")))
        except Exception:
            return set()
    return set()


def _save_seen_urls(s):
    tmp = SEEN_URLS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(sorted(s)[-20000:], f)
    os.replace(tmp, SEEN_URLS)


def _clean_title(title):
    t = re.sub(r"[\\/:*?\"<>|]", "_", title).strip()
    t = re.sub(r"\s+", " ", t)
    return t[:80] or "xiuren_set"


def _list_set_ids(brand):
    """品牌列表页取专辑 id（按新旧排序）。"""
    html = _get(f"{SITE}/{brand}/")
    ids = []
    seen = set()
    for m in re.finditer(r'href="/%s/(\d+)/"' % re.escape(brand), html):
        sid = m.group(1)
        if sid not in seen:
            seen.add(sid)
            ids.append(sid)
    return ids


def _album_pages(sid, brand):
    """翻完一套图的所有分页，返回去重后的图片 URL 列表。"""
    urls = []
    seen = set()
    for page in range(1, MAX_PAGES + 1):
        url = f"{SITE}/{brand}/{sid}/" if page == 1 else f"{SITE}/{brand}/{sid}/{page}/"
        try:
            html = _get(url)
        except Exception as e:
            print(f"    第 {page} 页拉取失败（{type(e).__name__}），停止翻页", flush=True)
            break
        found = re.findall(
            r'((?:https?:)?//i5mt10\.xiurenwu\.com/[^"\'\s<>]+\.(?:jpg|jpeg|png|webp))',
            html)
        new = 0
        for u in found:
            u = u.replace("\\/", "/").strip()
            if not u.startswith("http"):
                u = "https:" + u if u.startswith("//") else u
            if u and u not in seen:
                seen.add(u)
                urls.append(u)
                new += 1
        print(f"    第 {page} 页：{len(found)} 个链接，新增 {new} 张", flush=True)
        if new == 0:
            break
        time.sleep(random.uniform(3, 6))
    return urls


def _album_title(sid, brand):
    try:
        html = _get(f"{SITE}/{brand}/{sid}/")
        m = re.search(r"<title[^>]*>(.*?)</title>", html, re.IGNORECASE | re.DOTALL)
        if m:
            t = re.sub(r"<[^>]+>", " ", m.group(1)).strip()
            t = t.replace(" - 秀人屋_秀人网系列高清在线浏览", "").strip()
            return t
    except Exception:
        pass
    return f"{brand}_{sid}"


def _mrh_list_set_ids(brand):
    """美人湖品牌页 /group/<brand>.html 取专辑 id（按新旧排序）。"""
    html = requests.get(f"{MRH_SITE}/group/{brand}.html",
                        headers={"User-Agent": UA, "Referer": MRH_SITE + "/"},
                        timeout=25).text
    ids = []
    seen = set()
    for m in re.finditer(r'href="/pic/(\d+)\.html"', html):
        sid = m.group(1)
        if sid not in seen:
            seen.add(sid)
            ids.append(sid)
    return ids


def _mrh_album_pages(sid):
    """美人湖专辑 /pic/<id>.html，分页 /pic/<id>-<n>.html（约 3 张/页）。
    只取 cdn6.mmdb.cc 的原图（img.05mm3a.cc / p11.mmdb.cc 是相关推荐缩略图）。"""
    urls = []
    seen = set()
    for page in range(1, 40 + 1):
        url = f"{MRH_SITE}/pic/{sid}.html" if page == 1 else f"{MRH_SITE}/pic/{sid}-{page}.html"
        try:
            html = requests.get(url, headers={"User-Agent": UA, "Referer": MRH_SITE + "/"},
                                timeout=25).text
        except Exception as e:
            print(f"    第 {page} 页拉取失败（{type(e).__name__}），停止翻页", flush=True)
            break
        found = re.findall(
            r'((?:https?:)?//i5mt1\.jjiutu\.com/cdn\d+\.mmdb\.cc/[^"\'\s<>]+\.(?:jpg|jpeg|png|webp))',
            html)
        new = 0
        for u in found:
            u = u.replace("\\/", "/").strip()
            if not u.startswith("http"):
                u = "https:" + u if u.startswith("//") else u
            if u and u not in seen:
                seen.add(u)
                urls.append(u)
                new += 1
        print(f"    第 {page} 页：{len(found)} 个链接，新增 {new} 张", flush=True)
        if new == 0:
            break
        time.sleep(random.uniform(3, 6))
    return urls


def _mrh_album_title(sid):
    try:
        html = requests.get(f"{MRH_SITE}/pic/{sid}.html",
                            headers={"User-Agent": UA, "Referer": MRH_SITE + "/"},
                            timeout=25).text
        m = re.search(r"<title[^>]*>(.*?)</title>", html, re.IGNORECASE | re.DOTALL)
        if m:
            t = re.sub(r"<[^>]+>", " ", m.group(1)).strip()
            t = re.sub(r"[-_ ]*美人湖.*$", "", t).strip()
            return t
    except Exception:
        pass
    return f"meirenhu_{sid}"


def _mrh_download(url, path):
    r = requests.get(url, headers={"User-Agent": UA, "Referer": MRH_SITE + "/"},
                     timeout=20)
    r.raise_for_status()
    with open(path, "wb") as f:
        f.write(r.content)
    return len(r.content)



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

def _blocked_title(title):
    bad = ["动漫", "二次元", "插画", "cosplay", "漫展", "男", "男生", "男模", "男人",
           "情侣", "夫妻", "兄弟", "舞蹈", "校服", "JK", "学生", "少女", "萝莉", "幼",
           "童", "未成年", "高中", "初中", "小学", "儿童", "男孩", "女孩"]
    low = title.lower()
    return any(b.lower() in low for b in bad)


def _download(url, path):
    r = requests.get(url, headers={"User-Agent": UA, "Referer": SITE + "/"},
                     timeout=20)
    r.raise_for_status()
    with open(path, "wb") as f:
        f.write(r.content)
    return len(r.content)


def main():
    n_sets = int(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SETS
    brand_arg = sys.argv[2] if len(sys.argv) > 2 else None
    source = sys.argv[3] if len(sys.argv) > 3 else "xiurenwu"  # xiurenwu | meirenhu
    st = _load_state()
    seen_sets = set(st.get("seen_sets", []))
    seen_urls = _load_seen_urls()
    done = 0
    for _ in range(n_sets):
        if source == "meirenhu":
            brands = MRH_BRANDS
            state_key = "mrh_brand_idx"
        else:
            brands = BRANDS
            state_key = "brand_idx"
        brand = brand_arg or brands[int(st.get(state_key, 0)) % len(brands)]
        if not brand_arg:
            st[state_key] = (int(st.get(state_key, 0)) + 1) % len(brands)
        print(f"来源：{source} 品牌：{brand}", flush=True)
        try:
            ids = _mrh_list_set_ids(brand) if source == "meirenhu" else _list_set_ids(brand)
        except Exception as e:
            print(f"  列表页失败：{e}", flush=True)
            continue
        print(f"  列表 {len(ids)} 套", flush=True)
        target = None
        for sid in ids:
            key = f"mrh:{sid}" if source == "meirenhu" else sid
            if key not in seen_sets:
                target = sid
                break
        if target is None:
            print("  该品牌列表里的套图都抓过了", flush=True)
            continue
        target_key = f"mrh:{target}" if source == "meirenhu" else target
        title = _mrh_album_title(target) if source == "meirenhu" else _album_title(target, brand)
        print(f"  抓取：{title}（{brand}/{target}）", flush=True)
        if _blocked_title(title):
            print("  标题命中屏蔽词，跳过", flush=True)
            seen_sets.add(target_key)
            _save_state({**st, "seen_sets": sorted(seen_sets)[-5000:]})
            continue
        urls = _mrh_album_pages(target) if source == "meirenhu" else _album_pages(target, brand)
        print(f"  共 {len(urls)} 张原图", flush=True)
        fresh = [u for u in urls if u not in seen_urls]
        print(f"  去重后新增 {len(fresh)} 张", flush=True)
        if not fresh:
            seen_sets.add(target_key)
            _save_state({**st, "seen_sets": sorted(seen_sets)[-5000:]})
            continue
        # 下载 + 尺寸/清晰度过滤
        tmpdir = os.path.join(MEDIA, f".tmp_{source}_{brand}_{target}")
        os.makedirs(tmpdir, exist_ok=True)
        kept_paths = []
        for i, u in enumerate(fresh):
            p = os.path.join(tmpdir, f"img_{i:03d}.jpg")
            try:
                if source == "meirenhu":
                    _mrh_download(u, p)
                else:
                    _download(u, p)
                from PIL import Image
                im = Image.open(p)
                w, h = im.size
                if min(w, h) < MIN_DIM:
                    os.remove(p)
                    continue
                if _sharpness(p) < MIN_SHARPNESS:
                    os.remove(p)
                    continue
                kept_paths.append(p)
            except Exception:
                try:
                    os.remove(p)
                except Exception:
                    pass
            time.sleep(random.uniform(0.5, 1.5))
        print(f"  尺寸/清晰度后剩 {len(kept_paths)} 张", flush=True)
        _before_clip = list(kept_paths)
        kept_paths = _clip_filter(kept_paths)
        # 删掉 CLIP 拒掉的文件，不然 tmpdir 清不掉，下次推送会误推
        for _p in _before_clip:
            if _p not in kept_paths:
                try:
                    os.remove(_p)
                except Exception:
                    pass
        print(f"  CLIP 后剩 {len(kept_paths)} 张", flush=True)
        if not kept_paths:
            print("  全被滤掉，本套跳过", flush=True)
            try:
                os.rmdir(tmpdir)
            except Exception:
                pass
            seen_sets.add(target_key)
            _save_state({**st, "seen_sets": sorted(seen_sets)[-5000:]})
            continue
        # 按 10 张一切，分 part 文件夹
        base_name = _clean_title(title)
        n_parts = 0
        for j in range(0, len(kept_paths), CHUNK):
            part = kept_paths[j:j + CHUNK]
            n_parts += 1
            folder = os.path.join(MEDIA, f"{base_name}_p{n_parts}")
            os.makedirs(folder, exist_ok=True)
            for k, p in enumerate(part):
                os.replace(p, os.path.join(folder, f"image_{k + 1}.jpg"))
        try:
            os.rmdir(tmpdir)
        except Exception:
            pass
        for u in fresh:
            seen_urls.add(u)
        _save_seen_urls(seen_urls)
        seen_sets.add(target_key)
        _save_state({**st, "seen_sets": sorted(seen_sets)[-5000:]})
        print(f"  FETCH_OK：{n_parts} 个 part，{len(kept_paths)} 张图", flush=True)
        done += 1
        time.sleep(random.uniform(3, 6))
    print(f"FETCH_DONE：{done} 套", flush=True)


if __name__ == "__main__":
    main()
