# -*- coding: utf-8 -*-
"""微博关键词搜索 + 下载图片（试水版）。
逻辑与小红书 run_search.py 一致：关键词轮换、每天只搜两轮、绝不触发风控。
风控要点（按开源项目 MediaCrawler / weiboSpider 与社区反馈）：
- 必须用登录态：m.weibo.cn 的 SUB Cookie（电脑版 weibo.com 的 SUB 不认，会 302 到登录页）。
- 单账号单 IP：只用这一个微博账号，只跑上海服务器这一个 IP。
- 并发 = 1，请求间隔随机 3-6 秒（固定间隔本身就是机器人特征；社区共识 1 分钟超 10 次会临时封 IP）。
- 一天只搜两轮（09:00 / 15:00），一次 10-20 条；错开晚 8-10 点高峰。
- 遇到 432 / 302 登录页 / 非 JSON，立即停并报“失效”，绝不重试登录。
- 只拉公开搜索结果，不碰私信、不评论、不点赞。
图片过滤：
- 最小边 >= 500px；Laplacian 清晰度 >= 250（与 Nodaroo 机器人同阈值）。
- CLIP 过滤（与 Nodaroo 机器人同一套标签；需服务器装好 torch+transformers，
  未装好时自动跳过、只用上面两项）：美女标签须胜出且 >=0.35；
  硬拒：动漫/插画 >=0.20，AI 图 >=0.20，faceless >=0.6，creepy/低质 >=0.5。
  水印不拒（用户 2026-12-04：部分有水印也可以，只要图像质量高就行）。
  这一步解决“AI 图”问题；微博图的水印是原图自带的（如 520yuewei.com 站点水印），
  换 large/mw2000 尺寸去不掉；小红书 API 返回的是无水印原图，所以干净。
- URL 去重（seen_urls.json）+ 推送时 dHash 内容去重（push_to_tg.py 已有）。
用法: python run_search.py [条数，默认 21] [关键词，可选；不给则按轮换表取]
      python run_search.py accounts [条数，默认 10]  # 跟账号模式：轮流抓 accounts.json 里博主的主页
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

# 国内镜像下模型（服务器在大陆，huggingface.co 直连慢）
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

import requests
from dotenv import load_dotenv

BASE = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(BASE, "datas", "media_datas")
STATE = os.path.join(BASE, "keyword_state.json")
COUNT_CONF = os.path.join(BASE, "search_count.conf")
SEEN_URLS = os.path.join(BASE, "seen_urls.json")
ACCOUNTS_FILE = os.path.join(BASE, "accounts.json")
ACCOUNT_STATE = os.path.join(BASE, "account_state.json")

# P0 2026-12-14: circuit breaker - 2 consecutive LOGIN_EXPIRED -> pause 24h, no platform requests while paused
CB_STATE=os.path.join(BASE,".circuit_breaker.json")
def _cb_load():
    try: return json.load(open(CB_STATE,encoding="utf-8"))
    except Exception: return {"failures":0,"pause_until":0}
def _cb_save(st):
    tmp=CB_STATE+".tmp"; json.dump(st,open(tmp,"w",encoding="utf-8")); os.replace(tmp,CB_STATE)
def _cb_paused():
    st=_cb_load()
    if time.time()<float(st.get("pause_until") or 0):
        print(f"PAUSED_NEED_COOKIE: until {time.strftime('%Y-%m-%d %H:%M',time.localtime(st['pause_until']))}, skip platform requests",flush=True); return True
    return False
def _cb_fail():
    st=_cb_load(); st["failures"]=int(st.get("failures") or 0)+1
    if st["failures"]>=2: st["pause_until"]=time.time()+86400
    _cb_save(st); print(f"CIRCUIT_BREAKER failures={st['failures']} pause_until={st.get('pause_until')}",flush=True)
def _cb_ok():
    _cb_save({"failures":0,"pause_until":0})


load_dotenv(os.path.join(BASE, ".env"))
SUB = os.getenv("WEIBO_SUB", "")
SUBP = os.getenv("WEIBO_SUBP", "")
# PC版完整Cookie集可被移动API接受(2026-12-12实测ok=1); 仅SUB/SUBP会被302
COOKIE_HDR = os.getenv("WEIBO_COOKIE", "") or ("SUB=" + SUB + "; SUBP=" + SUBP)

UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0.3 Mobile/15E148 Safari/604.1"
API = "https://m.weibo.cn/api/container/getIndex"

# 明星名（已验证）与用户词库新词交错轮换，共 30 词
ROTATION = [
            # 2026-12-10 按日志产量重排：明星名/旗袍/街拍等高产词前置，黑色/健身/日系等低产沉底
            "杨紫", "杨幂", "旗袍", "智性穿搭", "街拍",
            "刘亦菲", "明星街拍", "赵丽颖", "女星写真",
            "迪丽热巴", "性感辣妹", "连衣裙穿搭", "韩国女星",
            "金智秀", "御姐", "气质美女", "民族美学", "裴珠泫",
            "港风", "韩系穿搭", "美女穿搭", "林允儿",
            "氛围感美女", "轻熟女", "姐感穿搭", "辣妹", "纯欲风",
            "复古穿搭", "法式穿搭", "瑜伽裤穿搭", "古风", "东方美",
            "白色穿搭", "美女", "瑜伽穿搭", "黑色穿搭",
            "健身穿搭", "日系穿搭"]

MIN_DIM = 500
MIN_SHARPNESS = 250.0

# 平台生成的无关帖子（不含真人照片，下载了也会被 CLIP 拒掉）：直接跳过不下载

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

BLOCK_TEXT = ["那年今天", "周年庆", "微博周年", "扫码验证", "扫码关注", "抽奖", "转发抽奖", "关注抽奖", "欧美", "日本女星", "日星", "泰国女星", "泰星",
              # 质量拦截补全（2026-12-10）：老年/AI/动漫/素材/教程/男性/母婴标题直接跳过不下载
              "奶奶", "老人", "老年", "婆婆", "大妈", "银发", "AI生成", "AI绘画", "ai绘画", "动漫", "插画",
              "壁纸", "头像", "表情包", "素材", "教程", "男生穿搭", "男士", "帅哥", "孕妇", "母婴", "带货", "广告"]


def _sharpness(path):
    """Laplacian 清晰度（纯 PIL + numpy）。失败返回 -1（不过滤，交给推送时判断）。"""
    try:
        import numpy as np
        from PIL import Image
        im = Image.open(path).convert("L")
        a = np.asarray(im, dtype=np.float64)
        lap = (-4 * a[1:-1, 1:-1] + a[:-2, 1:-1] + a[2:, 1:-1] + a[1:-1, :-2] + a[1:-1, 2:])
        return float(lap.var())
    except Exception:
        return -1.0


# ---- CLIP 过滤（与 Nodaroo 机器人同一套标签/阈值）----
# ---- CLIP 过滤（2026-12-05 改为 4 标签，与小红书同一套）----
# 旧 12 标签里“水印”和“普通随手拍”会抢走美女标签的胜出，导致好图全被毙掉。
# 水印不再用标签判断（用户：质量高的话可以带水印），质量由清晰度/尺寸门槛保证。
_CLIP_LABELS = [
    "a photograph of a beautiful woman",       # 0 须胜出且 >= 0.35
    "a photograph of a man",                    # 1
    "an AI-generated image of a woman",         # 2 硬拒 >= 0.20
    "an anime style image",                     # 3 硬拒 >= 0.20
    "a printed magazine page full of text",     # 4 硬拒 >= 0.30（杂志封面/满版文字）
    "a text-only image with no person in it",   # 5 硬拒 >= 0.30（纯文字图，无真人）
    "a tutorial or how-to image with text instructions",  # 6 硬拒 >= 0.30（教程/科普图）
    "a photograph of an elderly old woman with grey hair and wrinkles",  # 硬拒 >= 0.15（2026-12-09 老年图漏推）
    "a photograph of a young child",  # 硬拒 >= 0.15（2026-12-10 未成年漏推）
]
_CLIP = {"model": None, "proc": None, "tried": False}


def _clip_filter(paths):
    """返回通过 CLIP 的图片路径子集。torch 未装好时返回原样（不过滤），并打印提示。"""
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
            print(f"  CLIP 未装好，跳过 AI/水印过滤（{type(e).__name__}）", flush=True)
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
                # 硬拒：AI / 动漫（水印、随手拍标签已去掉，见上）
                if probs[2] >= 0.20:
                    print(f"    CLIP 拒 {os.path.basename(p)}：AI {probs[2]:.2f}", flush=True)
                    continue
                if probs[3] >= 0.20:
                    print(f"    CLIP 拒 {os.path.basename(p)}：动漫 {probs[3]:.2f}", flush=True)
                    continue
                if probs[4] >= 0.30:
                    print(f"    CLIP 拒 {os.path.basename(p)}：杂志文字 {probs[4]:.2f}", flush=True)
                    continue
                if probs[5] >= 0.30:
                    print(f"    CLIP 拒 {os.path.basename(p)}：纯文字图 {probs[5]:.2f}", flush=True)
                    continue
                if probs[7] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：老年 {probs[7]:.2f}", flush=True)
                    continue
                if probs[8] >= 0.15:
                    print(f"    CLIP 拒 {os.path.basename(p)}：儿童 {probs[8]:.2f}", flush=True)
                    continue
                if probs[6] >= 0.30:
                    print(f"    CLIP 拒 {os.path.basename(p)}：教程图 {probs[6]:.2f}", flush=True)
                    continue
                if best != 0 or probs[0] < 0.35:
                    print(f"    CLIP 拒 {os.path.basename(p)}：美女标签 {probs[0]:.2f}（最高是 {best}）", flush=True)
                    continue
                kept.append(p)
            except Exception:
                print(f"    CLIP 拒 {os.path.basename(p)}：图片异常无法判定", flush=True)
                continue
        return kept
    except Exception as e:
        print(f"  CLIP 出错，跳过本批过滤（{type(e).__name__}）", flush=True)
        return list(paths)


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


def _next_keyword():
    st = {"index": 0}
    if os.path.exists(STATE):
        try:
            st = json.load(open(STATE, encoding="utf-8"))
        except Exception:
            pass
    st = _as_dict(st)
    idx = int(st.get("index", 0) or 0) % len(ROTATION)
    kw = ROTATION[idx]
    st["index"] = (idx + 1) % len(ROTATION)
    st["last"] = kw
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False)
    return kw


def _default_count():
    if os.path.exists(COUNT_CONF):
        try:
            return int(open(COUNT_CONF, encoding="utf-8").read().strip())
        except Exception:
            pass
    return 21


def _search(keyword, page):
    params = {"containerid": "100103type=1&q=" + keyword,
              "page_type": "searchall", "page": page}
    headers = {"User-Agent": UA, "Referer": "https://m.weibo.cn/",
               "Cookie": COOKIE_HDR}
    r = requests.get(API, params=params, headers=headers, timeout=15, allow_redirects=False)
    if r.status_code in (302, 432):
        return None, "LOGIN_EXPIRED"
    if r.status_code != 200:
        return None, "HTTP_" + str(r.status_code)
    try:
        j = r.json()
    except Exception:
        return None, "NOT_JSON"
    if not isinstance(j, dict) or not j.get("ok"):
        return None, "API_NOT_OK"
    posts = []
    for c in _as_dict(j.get("data")).get("cards") or []:
        mb = _as_dict(c).get("mblog")
        if isinstance(mb, dict) and mb:
            posts.append(mb)
    return posts, "OK"


def _user_timeline(uid, page=1):
    """抓某博主的主页时间线（containerid=107603<uid>）。返回 (posts, status)。"""
    params = {"containerid": "107603" + str(uid), "page": page}
    headers = {"User-Agent": UA, "Referer": "https://m.weibo.cn/",
               "Cookie": COOKIE_HDR}
    r = requests.get(API, params=params, headers=headers, timeout=15, allow_redirects=False)
    if r.status_code in (302, 432):
        return None, "LOGIN_EXPIRED"
    if r.status_code != 200:
        return None, "HTTP_" + str(r.status_code)
    try:
        j = r.json()
    except Exception:
        return None, "NOT_JSON"
    if not isinstance(j, dict) or not j.get("ok"):
        return None, "API_NOT_OK"
    posts = []
    for c in _as_dict(j.get("data")).get("cards") or []:
        mb = _as_dict(c).get("mblog")
        if isinstance(mb, dict) and mb:
            posts.append(mb)
    return posts, "OK"


def _load_accounts():
    if os.path.exists(ACCOUNTS_FILE):
        try:
            return json.load(open(ACCOUNTS_FILE, encoding="utf-8"))
        except Exception:
            return []
    return []


def _next_account():
    """轮换取下一个要抓的账号，返回 (account_dict, index)。"""
    accs = _load_accounts()
    if not accs:
        return None, 0
    st = {"index": 0}
    if os.path.exists(ACCOUNT_STATE):
        try:
            st = json.load(open(ACCOUNT_STATE, encoding="utf-8"))
        except Exception:
            pass
    st = _as_dict(st)
    idx = int(st.get("index", 0) or 0) % len(accs)
    acc = accs[idx]
    st["index"] = (idx + 1) % len(accs)
    st["last"] = _as_dict(acc).get("name", "")
    with open(ACCOUNT_STATE, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False)
    return acc, idx


def main():
    if _cb_paused():
        return
    if not SUB:
        print("SEARCH_FAIL: no WEIBO_SUB in .env", flush=True)
        return
    # 跟账号模式：python run_search.py accounts [条数]
    if len(sys.argv) > 1 and sys.argv[1] == "accounts":
        count = int(sys.argv[2]) if len(sys.argv) > 2 else 10
        # 2026-12-10 提产：每轮抓 2 个账号（原 1 个）。API 请求 2 次/轮、8 次/天，
        # 账号间随机间隔 3-6 秒，远低于风控线（>10 次/分钟临时封 IP）。
        for slot in range(2):
            acc, _ = _next_account()
            if not acc:
                print("SEARCH_FAIL: no accounts in accounts.json", flush=True)
                return
            uid = str(acc["uid"])
            print(f"ACCOUNT: {acc.get('name', '')} ({uid}) COUNT: {count}", flush=True)
            posts, status = _user_timeline(uid, page=1)
            if posts is None:
                print(f"SEARCH_FAIL: {status}", flush=True)
                print("失效" if status == "LOGIN_EXPIRED" else "SEARCH_FAIL", flush=True)
                _cb_fail() if status == "LOGIN_EXPIRED" else None
                return
            print(f"  主页第 1 页：{len(posts)} 条", flush=True)
            with_pics = [p for p in posts if isinstance(p, dict) and p.get("pics")]
            saved = _download_posts(with_pics[:count], count)
            # 低产账号（主页第一页多为已看过）翻第 2 页补量：仅低产时 +1 次 API
            if saved < 2:
                time.sleep(random.uniform(3, 6))
                posts2, status2 = _user_timeline(uid, page=2)
                if posts2:
                    print(f"  主页第 2 页：{len(posts2)} 条（第1页仅保留 {saved} 条，补抓）", flush=True)
                    wp2 = [p for p in posts2 if isinstance(p, dict) and p.get("pics")]
                    _download_posts(wp2[:count], count)
                elif status2 == "LOGIN_EXPIRED":
                    print("失效", flush=True); _cb_fail()
                    return
            if slot == 0:
                time.sleep(random.uniform(3, 6))
        return
    count = int(sys.argv[1]) if len(sys.argv) > 1 else _default_count()
    # 2026-12-10 提产：每轮搜 2 个轮换词（原 1 个），词间随机间隔 3-6 秒；
    # 搜索 API 2 次/轮、8 次/天，远低于风控线。显式传词时只搜该词。
    keywords = [sys.argv[2]] if len(sys.argv) > 2 else [_next_keyword(), _next_keyword()]
    for _ki, keyword in enumerate(keywords):
        if _ki:
            time.sleep(random.uniform(3, 6))
        _keyword_round(keyword, count)


def _keyword_round(keyword, count):
    print(f"KEYWORD: {keyword} COUNT: {count}", flush=True)

    seen_urls = _load_seen_urls()
    got_posts = []
    page = 1
    # 一页 10 条；多翻几页直到凑够 count（每页之间随机 3-6 秒）
    while len(got_posts) < count and page <= 10:
        posts, status = _search(keyword, page)
        if posts is None:
            print(f"SEARCH_FAIL: {status} (page {page})", flush=True)
            print("失效" if status == "LOGIN_EXPIRED" else "SEARCH_FAIL", flush=True)
            _cb_fail() if status == "LOGIN_EXPIRED" else None
            return
        _cb_ok()
        got_posts.extend(posts)
        print(f"  page {page}: {len(posts)} 条", flush=True)
        if not posts:
            break  # 空页止损（微博搜索第2页起恒为0，白翻页只增加风控风险）
        if len(got_posts) >= count:
            break
        page += 1
        time.sleep(random.uniform(3, 6))

    # 只要带图的帖子，按顺序取 count 条
    with_pics = [p for p in got_posts if isinstance(p, dict) and p.get("pics")]
    # 多图帖优先（相册更丰满）；候选放宽到 count*2，保留满 count 条即停，
    # 处理的是已抓回的帖子，不增加搜索 API 请求
    with_pics.sort(key=lambda p: len(p.get("pics") or []), reverse=True)
    chosen = with_pics[:count * 2]
    print(f"带图帖子 {len(with_pics)} 条，候选 {len(chosen)} 条，目标保留 {count} 条", flush=True)
    _download_posts(chosen, count)



def _as_dict(v):
    return v if isinstance(v, dict) else {}


def _pic_url(pic):
    """从 pics 元素取图片 URL，兼容 dict / URL 字符串 / JSON 字符串 / 嵌套列表。

    微博接口 pics 元素形态不稳定：通常是 {"large": {"url": ...}, "url": ...}，
    偶尔是纯 URL 字符串（2026-12-08 09:00 轮因此崩溃）。取不到返回 ""，绝不抛异常。
    """
    try:
        if isinstance(pic, dict):
            large = pic.get("large")
            if isinstance(large, dict) and large.get("url"):
                return str(large["url"])
            if isinstance(large, str) and large.startswith("http"):
                return large
            url = pic.get("url")
            return str(url) if url else ""
        if isinstance(pic, str):
            s = pic.strip()
            if s.startswith("http"):
                return s
            if s.startswith("{") or s.startswith("["):
                return _pic_url(json.loads(s))
            return ""
        if isinstance(pic, (list, tuple)):
            for item in pic:
                url = _pic_url(item)
                if url:
                    return url
            return ""
    except Exception:
        return ""
    return ""


def _download_posts(chosen, count):
    """下载一批帖子的图片：尺寸 + 清晰度 + CLIP 过滤，保存到 media_datas。"""
    seen_urls = _load_seen_urls()
    dl_headers = {"User-Agent": UA, "Referer": "https://m.weibo.cn/"}
    saved_notes = 0
    saved_imgs = 0
    for p in chosen:
        try:
            # 跳过平台生成的无关帖子（那年今天/抽奖/扫码等，无真人照片）
            raw_text = p.get("text") if isinstance(p.get("text"), str) else ""
            clean_text = re.sub(r"<[^>]+>", "", raw_text)
            if _minor_title_blocked(clean_text) or any(b in clean_text for b in BLOCK_TEXT):
                print(f"  跳过平台帖 {clean_text[:20]}", flush=True)
                continue
            # 预跳过：整帖图片 URL 都看过则直接跳过（不下载、不 sleep），把时间留给新帖
            _pics0 = p.get("pics") or []
            if isinstance(_pics0, (str, dict)):
                _pics0 = [_pics0]
            _urls0 = [_pic_url(x) for x in _pics0] if isinstance(_pics0, (list, tuple)) else []
            if _urls0 and all((not u) or u in seen_urls for u in _urls0):
                continue
            author = str(_as_dict(p.get("user")).get("screen_name") or "weibo").strip() or "weibo"
            mid = str(p.get("mid") or p.get("id") or "")
            # 文件夹名只留安全字符
            safe_author = "".join(ch for ch in author if ch.isalnum() or ch in ("_", "-", " "))
            folder = os.path.join(MEDIA, f"{safe_author}_{mid}")
            os.makedirs(folder, exist_ok=True)
            kept_paths = []
            pics = p.get("pics") or []
            if isinstance(pics, (str, dict)):
                pics = [pics]
            elif not isinstance(pics, (list, tuple)):
                pics = []
            for i, pic in enumerate(pics):
                url = _pic_url(pic)
                if not url or url in seen_urls:
                    continue
                try:
                    rr = requests.get(url, headers=dl_headers, timeout=15)
                    if rr.status_code != 200 or len(rr.content) < 20000:
                        continue
                    ext = ".jpg"
                    if ".png" in url:
                        ext = ".png"
                    elif ".webp" in url:
                        ext = ".webp"
                    fp = os.path.join(folder, f"image_{i + 1}{ext}")
                    with open(fp, "wb") as f:
                        f.write(rr.content)
                    # 过滤：尺寸 + 清晰度
                    try:
                        from PIL import Image
                        im = Image.open(fp)
                        if min(im.size) < MIN_DIM:
                            os.remove(fp)
                            continue
                    except Exception:
                        pass
                    sh = _sharpness(fp)
                    if 0 <= sh < MIN_SHARPNESS:
                        os.remove(fp)
                        continue
                    seen_urls.add(url)
                    kept_paths.append(fp)
                except Exception:
                    continue
            # CLIP 过滤（水印不拒，AI/动漫拒）：有模型时生效，未装好时原样通过
            n = 0
            if kept_paths:
                ok_paths = _clip_filter(kept_paths)
                for fp in kept_paths:
                    if fp not in ok_paths:
                        try:
                            os.remove(fp)
                        except Exception:
                            pass
                n = len(ok_paths)
            if n > 0:
                saved_notes += 1
                saved_imgs += n
                print(f"  {safe_author} ({mid}): {n} 张", flush=True)
            else:
                try:
                    os.rmdir(folder)
                except Exception:
                    pass
            if saved_notes >= count:
                break
            time.sleep(random.uniform(2, 4))
        except Exception as e:
            # 单条帖子解析/下载异常只跳过该条，绝不整轮崩（2026-12-08 pic=str 教训）
            print(f"  跳过异常帖子: {type(e).__name__}: {e}", flush=True)
            continue

    _save_seen_urls(seen_urls)
    print(f"SEARCH_OK: {saved_notes} 条笔记，{saved_imgs} 张图", flush=True)
    return saved_notes


if __name__ == "__main__":
    main()
