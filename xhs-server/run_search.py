# -*- coding: utf-8 -*-
"""服务器版搜索：只用 .env 里的 Cookie，过期就直接报失效，不扫码。
用法: ./venv/bin/python run_search.py [条数，默认21] [关键词，可选]
关键词不给时按 keyword_state.json 轮换（每次取下一个，用完一轮回到开头）；
给了就用给的词。轮换词库来自用户 2026-12-04 提供的 115 词小红书词库。

美女首选过滤（2026-12-05 用户要求：首选项是好看的漂亮女生，再按分类搜索推送）：
下载完成后，对本轮被触碰过的笔记逐张过 CLIP（8 标签）：
- 男的（man 标签胜出，或 man >= 0.35）直接删图；
- 硬拒：动漫/插画/AI >= 0.20，faceless >= 0.6，creepy/低质 >= 0.5；
- 必须是女的：美女标签 >= 0.20 且高于 man 标签（风景/物品/文字图会被拒）；
- 一张图不剩的笔记整个文件夹删掉，不会进推送队列。
CLIP 加载失败时不过滤（fail-open，只打日志），不影响搜索本身。
结构：media_datas/<作者>_<id>/<笔记标题>_<note_id>/图片，过滤以笔记文件夹为单位。
"""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# 国内镜像下模型（服务器在大陆，huggingface.co 直连慢）
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

from dotenv import load_dotenv
load_dotenv()
cookies = os.environ.get("COOKIES", "").strip()
if not cookies:
    print("EXPIRED: .env 里没有 COOKIES")
    sys.exit(2)
BASE = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(BASE, "datas", "media_datas")

# P0 2026-12-14 risk-control: jitter start (only lengthens), cap count<=36, queue>240 skip afternoon
import random as _rnd, time as _time
if not os.environ.get("XHS_NO_JITTER"):
    _j=_rnd.uniform(0,600); print(f"JITTER sleep {_j:.0f}s",flush=True); _time.sleep(_j)
def _queue_images():
    try: pushed=set(json.load(open(os.path.join(BASE,".pushed.json"),encoding="utf-8")))
    except Exception: pushed=set()
    n=0
    for root,dirs,files in os.walk(MEDIA):
        if root in pushed: continue
        n+=sum(1 for f in files if os.path.splitext(f)[1].lower() in (".jpg",".jpeg",".png",".webp"))
    return n
if _time.localtime().tm_hour>=14:
    _q=_queue_images(); print(f"QUEUE unpushed images={_q}",flush=True)
    if _q>240:
        print("SKIP afternoon search: queue>240, protect cookie",flush=True); sys.exit(0)



def _default_count():
    # 2026-12-04: 服务器 crontab 模式下，条数读 search_count.conf（文件里只有一个数字），
    # 没有该文件则默认 21。带了命令行参数则以参数为准。
    try:
        with open(os.path.join(BASE, "search_count.conf"), encoding="utf-8") as f:
            return int(f.read().strip())
    except Exception:
        return 21


count = min(36, int(sys.argv[1]) if len(sys.argv) > 1 else _default_count())  # P0 cap 36, never increase
STATE_FILE = os.path.join(BASE, "keyword_state.json")
DEFAULT_ROTATION = ["瑜伽裤穿搭", "健身穿搭", "美女", "黑色穿搭", "韩系穿搭", "旗袍", "智性穿搭", "民族美学", "连衣裙穿搭", "街拍", "瑜伽穿搭", "白色穿搭", "日系穿搭", "吊带裙穿搭", "性感辣妹", "跑步穿搭", "复古穿搭", "法式穿搭", "约会穿搭", "通勤穿搭", "旅行穿搭", "美女穿搭", "高跟鞋穿搭", "港风", "御姐", "气质美女", "姐感穿搭", "东方美气质", "轻熟女", "森系", "辣妹", "氛围感美女", "镜子自拍", "纯欲风", "碎花裙", "包臀裙", "古风", "氛围感人像", "胶片写真", "新中式穿搭", "港风美女", "韩国女星", "韩系写真"]
keyword = sys.argv[2] if len(sys.argv) > 2 else None
if keyword is None:
    try:
        st = json.load(open(STATE_FILE, encoding="utf-8"))
        rotation = st.get("rotation") or DEFAULT_ROTATION
        idx = int(st.get("index") or 0) % len(rotation)
    except Exception:
        rotation, idx = DEFAULT_ROTATION, 0
    keyword = rotation[idx]
    try:
        json.dump({"rotation": rotation, "index": (idx + 1) % len(rotation), "last": keyword}, open(STATE_FILE, "w", encoding="utf-8"), ensure_ascii=False)
    except Exception:
        pass
print("KEYWORD:", keyword)


# ---- 美女首选 CLIP 过滤 ----
# 教训（2026-12-05 实测）：8/12 标签 + 质量硬拒会把正常女生照也删光（穿搭照被“穿搭快照”
# 抢胜、舞台照被“低质”拒），导致队列断流。所以这里只守三条红线，用 4 标签做四选一：
#  1) 男的（man 胜出）直接删；
#  2) AI 图（AI 胜出）直接删；
#  3) 动漫（anime 胜出）直接删；
#  只有“美女”胜出才保留。风景/物品/文字图四个标签分都很低，美女不会胜出，会被拒。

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

_CLIP_LABELS = [
    "a photograph of a beautiful woman",       # 0 须胜出才保留
    "a photograph of a man",                    # 1 胜出即拒
    "an AI-generated image of a woman",         # 2 胜出即拒
    "an anime style image",                     # 3 胜出即拒
    "a text-only image with no person in it",   # 4 胜出即拒
    "a tutorial or how-to image with text instructions",  # 5 硬拒 >= 0.30（教程/科普图）
    "a photograph of an elderly old woman with grey hair and wrinkles",  # 硬拒 >= 0.15（2026-12-09 老年图漏推）
    "a photograph of a young child",  # 硬拒 >= 0.15（2026-12-10 未成年漏推）
]
_CLIP = {"model": None, "proc": None, "tried": False}
_IMG_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
MIN_DIM = 500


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


def _clip_filter(paths):
    """返回通过 CLIP 的图片路径子集。CLIP 未装好时返回原样（不过滤），并打印提示。"""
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
            print(f"  CLIP 未装好，跳过美女过滤（{type(e).__name__}）", flush=True)
            _CLIP["model"] = None
    if _CLIP["model"] is None:
        return [p for p in paths if not _is_text_card(p)]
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
            if _is_text_card(p):
                print(f"    CLIP 拒 {os.path.basename(p)}：纯文字图（纯色底启发式）", flush=True)
                continue
            try:
                im = Image.open(p).convert("RGB")
                if min(im.size) < MIN_DIM:
                    print(f"    CLIP 拒 {os.path.basename(p)}：尺寸太小 {im.size}", flush=True)
                    continue
                inp = proc(images=im, return_tensors="pt")
                with torch.no_grad():
                    vf = model.get_image_features(**inp)
                    vf = vf / vf.norm(dim=-1, keepdim=True)
                    logits = (vf @ tf.T) * model.logit_scale.exp()
                    probs = torch.softmax(logits, dim=-1)[0].tolist()
                best = max(range(len(probs)), key=lambda i: probs[i])
                if best == 1:
                    print(f"    CLIP 拒 {os.path.basename(p)}：男的 man={probs[1]:.2f}", flush=True)
                    continue
                if best == 2:
                    print(f"    CLIP 拒 {os.path.basename(p)}：AI {probs[2]:.2f}", flush=True)
                    continue
                if best == 3:
                    print(f"    CLIP 拒 {os.path.basename(p)}：动漫 {probs[3]:.2f}", flush=True)
                    continue
                if best == 4 or probs[4] >= 0.30:
                    print(f"    CLIP 拒 {os.path.basename(p)}：纯文字图 {probs[4]:.2f}", flush=True)
                    continue
                if probs[6] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：老年 {probs[6]:.2f}", flush=True)
                    continue
                if probs[7] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：儿童 {probs[7]:.2f}", flush=True)
                    continue
                if probs[5] >= 0.30:
                    print(f"    CLIP 拒 {os.path.basename(p)}：教程图 {probs[5]:.2f}", flush=True)
                    continue
                if probs[0] < 0.35:
                    print(f"    CLIP 拒 {os.path.basename(p)}：美女分太低 {probs[0]:.2f}", flush=True)
                    continue
                kept.append(p)
            except Exception:
                # 单图异常不再无条件放行：纯文字卡片照样拦，其余保留保量
                if _is_text_card(p):
                    print(f"    CLIP 拒 {os.path.basename(p)}：纯文字图（异常兜底）", flush=True)
                else:
                    kept.append(p)
        return kept
    except Exception as e:
        print(f"  CLIP 出错，跳过本批过滤（{type(e).__name__}）", flush=True)
        return [p for p in paths if not _is_text_card(p)]


def _folder_max_mtime(folder):
    """文件夹内所有文件的最新修改时间（用于判断本轮是否被搜索触碰过）。"""
    latest = 0.0
    for root, _dirs, files in os.walk(folder):
        for f in files:
            try:
                m = os.path.getmtime(os.path.join(root, f))
                if m > latest:
                    latest = m
            except OSError:
                pass
    return latest


def _iter_note_folders():
    """产出所有笔记文件夹。结构是 media_datas/<作者>_<id>/<笔记标题>_<note_id>/图片。
    推送以笔记文件夹为单位，所以过滤也必须以笔记为单位（不能按作者整删）。"""
    try:
        authors = os.listdir(MEDIA)
    except Exception:
        return
    for a in sorted(authors):
        ap = os.path.join(MEDIA, a)
        if not os.path.isdir(ap):
            continue
        direct_imgs = [f for f in os.listdir(ap)
                       if os.path.splitext(f)[1].lower() in _IMG_EXTS
                       and os.path.isfile(os.path.join(ap, f))]
        if direct_imgs:
            yield ap
        try:
            subs = os.listdir(ap)
        except Exception:
            continue
        for s in sorted(subs):
            sp = os.path.join(ap, s)
            if os.path.isdir(sp):
                yield sp


def _beauty_filter_new_notes(before):
    """只过滤本轮被搜索触碰过的笔记文件夹（新建的，或图片被重新下载过的）。
    before: {笔记文件夹路径: 搜索前最新文件 mtime}。返回（保留笔记数，删除笔记数）。"""
    import shutil
    notes = list(_iter_note_folders())
    touched = []
    for np_ in notes:
        m = _folder_max_mtime(np_)
        if np_ not in before or m > before.get(np_, 0) + 0.5:
            touched.append(np_)
    if not touched:
        print("FILTER: 本轮无新笔记", flush=True)
        return 0, 0
    kept_notes = 0
    dropped_notes = 0
    for folder in touched:
        # 2026-12-05 用户：标题带“欧美”的笔记不要（外国女人），整条删掉
        if _minor_title_blocked(os.path.basename(folder)) or _minor_title_blocked(os.path.basename(os.path.dirname(folder))):
            shutil.rmtree(folder, ignore_errors=True)
            dropped_notes += 1
            print(f"FILTER 删笔记（未成年标题）: {os.path.basename(folder)[:40]}", flush=True)
            continue
        if "欧美" in os.path.basename(folder):
            shutil.rmtree(folder, ignore_errors=True)
            dropped_notes += 1
            print(f"FILTER 删笔记（欧美）: {os.path.basename(folder)[:40]}", flush=True)
            continue
        imgs = []
        for root, _dirs, files in os.walk(folder):
            for f in sorted(files):
                if os.path.splitext(f)[1].lower() in _IMG_EXTS:
                    fp = os.path.join(root, f)
                    # 2026-12-08 漏推根因：原 >20000 字节门槛把白底文字图
                    # （WebP 仅 5-10KB）排除在过滤之外，整条笔记直接进队列。
                    # 现在所有图片都进过滤，不再按文件大小跳过。
                    imgs.append(fp)
        if not imgs:
            continue
        kept = _clip_filter(imgs)
        for fp in imgs:
            if fp not in kept:
                try:
                    os.remove(fp)
                except OSError:
                    pass
        if not kept:
            shutil.rmtree(folder, ignore_errors=True)
            dropped_notes += 1
            print(f"  FILTER 删笔记（无合格图）：{os.path.relpath(folder, MEDIA)}", flush=True)
        else:
            kept_notes += 1
    # 清掉已空的作者文件夹
    try:
        for a in os.listdir(MEDIA):
            ap = os.path.join(MEDIA, a)
            if os.path.isdir(ap) and not os.listdir(ap):
                shutil.rmtree(ap, ignore_errors=True)
    except Exception:
        pass
    print(f"FILTER_OK: 保留 {kept_notes} 条笔记，删除 {dropped_notes} 条笔记", flush=True)
    return kept_notes, dropped_notes


# 搜索前快照各笔记文件夹的文件 mtime，搜完只过滤被触碰过的（新建或重新下载）
try:
    _before = {}
    for _np in _iter_note_folders():
        _before[_np] = _folder_max_mtime(_np)
except Exception:
    _before = {}

try:
    from xhs_utils.xhs_auth import XHSUnifiedAuth
    from xhs_utils.common_util import init
    _c, base_path = init()
    auth = XHSUnifiedAuth.from_cookie(cookies)
    try:
        from spider.spider import Data_Spider
        Data_Spider(auth.pc).spider_some_search_note(keyword, count, base_path, save_choice="media-image", note_type=2)
        print("SEARCH_OK")
        _beauty_filter_new_notes(_before)
    except Exception as e:
        print("SEARCH_FAIL:", str(e)[:300])
        sys.exit(1)
    finally:
        try: auth.close()
        except Exception: pass
except Exception as e:
    print("SEARCH_FAIL:", str(e)[:300])
    sys.exit(1)
