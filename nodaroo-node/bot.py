#!/usr/bin/env python3
"""Sexy photo pusher - polls Duitang, Tuchong, Wallhaven and 4chan /s/
for new adult-women photos and sends them to a Telegram group via the
Bot API. Standard library only, plus an optional CLIP photo filter
(torch + transformers, installed on first run if missing).

Sources (see keywords.md for the full library):
  - Duitang napi search by keyword (no key, no login)
  - Tuchong tag API (no key, no login)
  - Wallhaven official API, SFW only, no key (categories=100 People)
  - 4chan /s/ catalog + thread JSON (no key, no login)

Config (bot_config.json, same directory):
    {
      "bot_token": "123456:ABC...",          // BotFather token, never commit
      "chat_id": "-1001234567890",
      "feeds": [],                            // optional RSS feeds
      "duitang_keywords": ["写真", "黑丝"],
      "tuchong_tags": ["性感", "人体"],
      "wallhaven_tags": ["woman", "model", "celebrity", "leggings",
                         "yoga pants", "mature"],
      "chan4_keywords": ["east asian", "tease"],
      "delete_ids": [19, 29],                 // message ids to delete once
      "interval_minutes": 30,
      "max_per_run": 8
    }

State (.bot-state.json): {"seen": [...], "sent_ids": [...],
"dt_start": {kw: offset}, "tc_page": {tag: page},
"wh_page": {tag: page}}.
Only sends new items. sent_ids records Telegram message ids so a batch
can be deleted later. Runs forever; callers should wrap run_forever()
so a crash here never takes down the main process.

Hard rules: adults only, real photos only, women only. The CLIP
zero-shot filter is the visual gate: an image is sent only when it is
classified as a photograph of a woman. Anime, AI art, illustrations,
posters, movie posters, men and irrelevant content are rejected. If the
filter cannot be loaded, Duitang items are skipped entirely (that source
mixes in anime/AI/posters) and only Tuchong + Wallhaven + 4chan run, all
verified real-photo sources. School-uniform / JK / youth coded content
is excluded from the library and from the text blocklist.
"""
import html
import io
import json
import os
import random
import re
import site
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, "bot_config.json")
STATE_PATH = os.path.join(BASE, ".bot-state.json")
MAX_IMAGE_BYTES = 20 * 1024 * 1024
IMG_EXT = (".jpg", ".jpeg", ".png", ".webp", ".gif")
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"}

# Text blocklist: skip a post when its title/description contains one of
# these (best-effort filter; the visual gate is the real check). The
# movie/news words catch film posters and entertainment-news posts that
# celebrity tags pull in (e.g. "今日上映《多喜一家人》梁冠华、蒋欣领衔").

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
    for m in re.finditer(r"(\\d{1,2})\\s*岁", t):
        if int(m.group(1)) < 18:
            return True
    for m in re.finditer(r"([一二两三四五六七八九十]{1,3})岁", t):
        age = _cn_age(m.group(1))
        if age is not None and age < 18:
            return True
    return False

BLOCK_TEXT = [
    "动漫", "二次元", "插画", "cosplay", "漫展", "男", "男生", "男模", "男人",
    "情侣", "夫妻", "兄弟", "舞蹈", "校服", "JK", "学生", "少女",
    "萝莉", "幼", "童", "未成年", "高中", "初中", "小学", "儿童", "男孩", "女孩",
    "上映", "电影", "海报", "预告", "领衔", "主演", "首映", "定档",
    "欧美",
    # 2026-12-06 用户：AI 图又漏推。今日头条/网易的“高颜值…写真组图推荐：Vol.23.0xx”
    # 系列是 AI 生成图打包成的文章，CLIP 的 AI 标签对这种写实 AI 常常不触发，
    # 直接按标题拦掉整个系列。真人写真帖不会用“组图推荐：Vol.”这种格式。
    "组图推荐",
    # 2026-12-06 18:36 用户：拉黑今日头条图源；素材天下那张低质量老图也不要。
    # “组图推荐”已拦但 17:06/17:26 同系列仍被推，说明光拦系列名不够——
    # 直接拉黑整个今日头条来源 + 素材站图库类标题。
    "今日头条",
    "素材天下", "素材编号", "写真素材", "图片下载", "图库",
    # 2026-12-06 19:17 用户：海滩比基尼外国女人又推了，标题“穿着泳衣的漂亮年轻女人图片素材”。
    # “图片素材”没拦到——补上图片素材和裸词“素材”（机器人标题里带“素材”几乎全是图库/素材站的老图）。
    "图片素材", "素材",
    # 2026-12-09 用户愤怒：影子机器人实推了一张老年女性街拍。标题层先拦
    # 老年词，视觉层另加 elderly CLIP 硬拒标签（见 CLIP_LABELS 末项）。
    "奶奶", "老人", "老年", "婆婆", "老太太", "大妈", "阿婆", "爷爷", "老头",
    "中老年", "退休", "银发",
    # 2026-12-10 未成年标题补强（年龄正则在 _minor_title_blocked）
    "女童", "男童", "幼儿", "幼童", "宝宝", "萌娃", "小女孩", "小男孩", "童装", "亲子装", "幼女", "童模",
]
BLOCK_THREAD = [
    "teen", "young", "school", "loli", "shota", "trap", "femboy", "male",
    "gay", "boy", "kid", "child", "underage", "jailbait",
]

# CLIP zero-shot labels. Index 0 is the only accepted class.
# Labels 6-9 are hard rejects when they score at/above their threshold,
# even if the woman label is on top. Faceless needs 0.5 (only a clear
# no-face shot is blocked, so a half-visible face still passes); watermark,
# creepy and low-quality need 0.35 (sensitive to small watermarks and
# ugly shots). Label 10 (ordinary outfit snapshot) is a competition
# item only, never a hard reject — it pulls plain clothes photos away
# from label 0. Model posters are allowed: label 3 is illustration-only
# (no "poster"), so a photo poster of a model scores on label 0.
CLIP_LABELS = [
    "a photograph of a beautiful woman",
    "a photograph of a man",
    "an anime or cartoon drawing",
    "a digital illustration or artwork",
    "a movie poster or advertisement with text",
    "a photograph of a landscape, building or object",
    "a photograph of a woman with no face visible",
    "a photograph with a watermark or text overlaid on the image",
    "a creepy, distorted, or unsettling face",
    "a low-quality, blurry, or amateur photograph",
    "an ordinary casual outfit snapshot",
    "an AI-generated image of a woman",
    # 2026-12-06 19:20 用户：丝绸洗护教程图又推了（“猫师傅 gz-778899000”）。
    # 教程/科普图里有人，纯文字标签不触发；加一个教程标签做硬拒。
    "a tutorial or how-to image with text instructions",
    # 2026-12-09: elderly woman street photo passed label 0 (no age label
    # existed). Hard reject >= 0.15 — young women score near 0 here.
    "a photograph of an elderly old woman with grey hair and wrinkles",
    # 2026-12-10: child label hard reject >= 0.15 (minor leak on XHS line)
    "a photograph of a young child",
]
CLIP_ACCEPT_PROB = 0.35  # raised 0.30 -> 0.35 on 2026-12-04 ~14:05 (user: bot is now the premium channel, only good-looking boutique images; XHS covers the broad stream)
CLIP_MODEL = "openai/clip-vit-base-patch32"
_classifier = None
_classifier_tried = False


def log(msg):
    print("[bot] " + msg, flush=True)


def _clean_str_list(value):
    return [v for v in (value or []) if isinstance(v, str) and v.strip()]


def load_config():
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    token = (cfg.get("bot_token") or "").strip()
    chat_id = str(cfg.get("chat_id") or "").strip()
    feeds = _clean_str_list(cfg.get("feeds"))
    dt = _clean_str_list(cfg.get("duitang_keywords"))
    tc = _clean_str_list(cfg.get("tuchong_tags"))
    wh = _clean_str_list(cfg.get("wallhaven_tags"))
    c4 = _clean_str_list(cfg.get("chan4_keywords"))
    pp = _clean_str_list(cfg.get("pornpics_tags"))
    sg = _clean_str_list(cfg.get("sogou_queries"))
    if not sg:
        sg = ["美女模特", "性感美女", "美女写真", "瑜伽裤美女", "泳装美女"]
    s360 = _clean_str_list(cfg.get("so360_queries"))
    if not s360:
        s360 = ["美女模特", "性感美女", "美女写真", "健身美女", "旗袍美女"]
    pj = _clean_str_list(cfg.get("pojiemima_brands"))
    if not pj:
        pj = ["mistar", "xiuren"]
    rh = _clean_str_list(cfg.get("rosihui_brands"))
    if not rh:
        rh = ["mistar", "rosi", "pans"]
    wc = _clean_str_list(cfg.get("wikimedia_categories"))
    if not wc:
        # Chinese-only (user 2026-12-04 ~14:05): no foreign women. The
        # Bikini/Swimwear/Fitness categories were removed — they are
        # mostly non-Chinese models.
        wc = ["Female_models_from_China", "Female_models_from_Taiwan",
              "Female_models_from_Hong_Kong", "Women_in_cheongsam"]
    bu = _clean_str_list(cfg.get("burst_topics"))
    if not bu:
        bu = ["yoga", "fitness", "fashion"]
    iso = _clean_str_list(cfg.get("isorepublic_keywords"))
    if not iso:
        iso = ["yoga", "fitness", "woman", "model"]
    xw = _clean_str_list(cfg.get("xiurenwu_brands"))
    if not xw:
        xw = ["xiuren", "feilin", "huayang", "imiss", "mfstar"]
    y25384 = _clean_str_list(cfg.get("y25384_brands"))
    if not y25384:
        y25384 = ["fanwai", "feilin", "huayang"]
    rapi = _clean_str_list(cfg.get("random_apis"))
    if not rapi:
        rapi = ["eyabc", "xxapi", "sjimg", "btstu", "atusu"]
    if not pp:
        # Default mature/milf tags (verified reachable, no key/login).
        pp = ["amateur-milf", "american-milf", "amateur-cougar", "busty",
              "hot-naked-women"]
    if not token or token.startswith("PASTE_"):
        raise ValueError("bot_token missing in bot_config.json")
    if not chat_id:
        raise ValueError("chat_id missing in bot_config.json")
    if not feeds and not dt and not tc and not wh and not c4 and not pp and not sg and not s360 and not pj and not rh and not wc and not bu and not iso:
        raise ValueError("no feeds, duitang_keywords, tuchong_tags, wallhaven_tags, chan4_keywords, pornpics_tags, sogou_queries, so360_queries, pojiemima_brands, rosihui_brands, wikimedia_categories, burst_topics or isorepublic_keywords in bot_config.json")
    delete_ids = []
    for v in cfg.get("delete_ids") or []:
        try:
            delete_ids.append(int(v))
        except (TypeError, ValueError):
            continue
    return {
        "bot_token": token,
        "chat_id": chat_id,
        "feeds": feeds,
        "duitang_keywords": dt,
        "tuchong_tags": tc,
        "wallhaven_tags": wh,
        "chan4_keywords": [k.lower() for k in c4],
        "pornpics_tags": pp,
        "sogou_queries": sg,
        "so360_queries": s360,
        "pojiemima_brands": pj,
        "rosihui_brands": rh,
        "wikimedia_categories": wc,
        "burst_topics": bu,
        "isorepublic_keywords": iso,
        "xiurenwu_brands": xw,
        "y25384_brands": y25384,
        "random_apis": rapi,
        "delete_ids": delete_ids,
        "interval_minutes": int(cfg.get("interval_minutes") or 30),
        "max_per_run": int(cfg.get("max_per_run") or 10),
        "drip_minutes": int(cfg.get("drip_minutes") or 5),
    }


def save_config_without_delete_ids():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception:  # noqa: BLE001 - nothing to clean up
        return
    if "delete_ids" not in cfg:
        return
    cfg.pop("delete_ids", None)
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)


def delete_message(token, chat_id, message_id):
    """Delete one message via the Bot API. Returns True on success."""
    body = urllib.parse.urlencode(
        {"chat_id": chat_id, "message_id": message_id}
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://api.telegram.org/bot%s/deleteMessage" % token,
        data=body, headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            result = json.loads(resp.read().decode("utf-8", "replace"))
        return bool(result.get("ok"))
    except Exception as exc:  # noqa: BLE001 - log and move on
        log("delete %s failed: %s" % (message_id, exc))
        return False


def load_state():
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {
            # 2026-12-06 用户：重复图还在推。seen 原先是 set，保存时用
            # sorted(...)[-1000:] 截断——按字母顺序截，360: 开头的 URL
            #（字母序靠前）最先被丢，等于 360 的去重记录最先失效。
            # 改成按插入顺序保留最近 5000 条，sent_hashes 500 -> 2000。
            "seen": dict.fromkeys(data.get("seen") or []),
            "sent_ids": list(data.get("sent_ids") or []),
            "dt_start": dict(data.get("dt_start") or {}),
            "tc_page": dict(data.get("tc_page") or {}),
            "wh_page": dict(data.get("wh_page") or {}),
            "pp_offset": dict(data.get("pp_offset") or {}),
            "v_streak": int(data.get("v_streak") or 0),
            "sg_start": dict(data.get("sg_start") or {}),
            "so360_sn": dict(data.get("so360_sn") or {}),
            "pj_idx": dict(data.get("pj_idx") or {}),
            "rh_idx": dict(data.get("rh_idx") or {}),
            "wc_cont": dict(data.get("wc_cont") or {}),
            "bu_page": dict(data.get("bu_page") or {}),
            "iso_page": dict(data.get("iso_page") or {}),
            "xw_idx": dict(data.get("xw_idx") or {}),
            "ax_idx": int(data.get("ax_idx") or 0),
            "y25384_idx": dict(data.get("y25384_idx") or {}),
            "sent_hashes": list(data.get("sent_hashes") or []),
        }
    except Exception:  # noqa: BLE001 - fresh start on any state problem
        return {"seen": {}, "sent_ids": [], "dt_start": {}, "tc_page": {}, "wh_page": {}, "pp_offset": {}, "v_streak": 0, "sg_start": {}, "so360_sn": {}, "pj_idx": {}, "rh_idx": {}, "wc_cont": {}, "bu_page": {}, "iso_page": {}, "xw_idx": {}, "ax_idx": 0, "y25384_idx": {}, "sent_hashes": []}


def save_state(state):
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(
            {
                "seen": list(state["seen"].keys())[-5000:],
                "sent_ids": list(state["sent_ids"])[-200:],
                "dt_start": state["dt_start"],
                "tc_page": state["tc_page"],
                "wh_page": state["wh_page"],
                "pp_offset": state["pp_offset"],
                "v_streak": state.get("v_streak", 0),
                "sg_start": state.get("sg_start", {}),
                "so360_sn": state.get("so360_sn", {}),
                "pj_idx": state.get("pj_idx", {}),
                "rh_idx": state.get("rh_idx", {}),
                "wc_cont": state.get("wc_cont", {}),
                "bu_page": state.get("bu_page", {}),
                "iso_page": state.get("iso_page", {}),
                "xw_idx": state.get("xw_idx", {}),
                "ax_idx": state.get("ax_idx", 0),
                "y25384_idx": state.get("y25384_idx", {}),
                "sent_hashes": list(state.get("sent_hashes") or [])[-2000:],
            },
            f,
        )
    os.replace(tmp, STATE_PATH)


def fetch_bytes(url, timeout=25, extra_headers=None):
    headers = dict(UA)
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read(), resp.headers.get_content_type()


def blocked_text(text):
    low = (text or "").lower()
    return _minor_title_blocked(text) or any(w.lower() in low for w in BLOCK_TEXT)


def fetch_duitang(keyword, start=0, limit=20):
    """Duitang napi search. Returns [(guid, title, image_url, referer)]."""
    url = ("https://www.duitang.com/napi/blog/list/by_search/?kw=%s&start=%d&limit=%d"
           % (urllib.parse.quote(keyword), start, limit))
    data, _ctype = fetch_bytes(url, timeout=25)
    payload = json.loads(data.decode("utf-8", "replace"))
    items = []
    for b in (payload.get("data") or {}).get("object_list", []):
        img = ((b.get("photo") or {}).get("path") or "").strip()
        if not img:
            continue
        title = (b.get("msg") or "").strip()
        if blocked_text(title):
            continue
        items.append(("dt:" + img, title, img, "https://www.duitang.com/"))
    return items


def fetch_tuchong(tag, page=1, page_size=20):
    """Tuchong tag posts. Returns [(guid, title, image_url, referer)].

    The referer is the post's own page: photo.tuchong.com returns 403
    for some authors when the referer is only the site home page.
    """
    url = ("https://tuchong.com/rest/tags/%s/posts?page=%d&page_size=%d"
           % (urllib.parse.quote(tag), page, page_size))
    data, _ctype = fetch_bytes(url, timeout=25,
                               extra_headers={"Referer": "https://tuchong.com/"})
    payload = json.loads(data.decode("utf-8", "replace"))
    items = []
    for post in payload.get("postList", []):
        title = (post.get("title") or "").strip()
        if blocked_text(title):
            continue
        author = post.get("author_id")
        post_url = post.get("url") or ""
        if not post_url and post.get("post_id"):
            post_url = "https://tuchong.com/%s/" % post.get("post_id")
        if not post_url:
            post_url = "https://www.tuchong.com/"
        for im in post.get("images", []):
            img_id = im.get("img_id")
            if not author or not img_id:
                continue
            img = "https://photo.tuchong.com/%s/f/%s.jpg" % (author, img_id)
            items.append(("tc:" + img, title, img, post_url))
    return items


def fetch_wallhaven(tag, page=1, per_page=24):
    """Wallhaven official API, SFW only, no key. Categories=100 (People).

    Returns [(guid, title, image_url, referer)]. NSFW search needs a
    free API key (not set here), so purity stays 100 (SFW).
    """
    url = ("https://wallhaven.cc/api/v1/search?q=%s&categories=100"
           "&purity=100&sorting=date_added&order=desc&page=%d&per_page=%d"
           % (urllib.parse.quote(tag), page, per_page))
    data, _ctype = fetch_bytes(url, timeout=25)
    payload = json.loads(data.decode("utf-8", "replace"))
    items = []
    for w in payload.get("data", []):
        img = (w.get("path") or "").strip()
        if not img:
            continue
        tag_names = [t.get("name") for t in (w.get("tags") or []) if t.get("name")]
        title = ", ".join(tag_names[:3]) or tag
        if blocked_text(title):
            continue
        items.append(("wh:" + img, title, img, "https://wallhaven.cc/"))
    return items


def fetch_pornpics(tag, offset=0, limit=20):
    """Pornpics tag page (no key/login). Returns [(guid, title, image_url, referer)].

    offset=0 returns HTML (first batch); offset>0 returns a JSON list of
    galleries. The thumbnail used is t_url_460 (the 460-path CDN URL,
    which serves the full-size image, verified 800x1200). Only
    mature/milf tags are configured, keeping young/JAV content out; the
    shared text blocklist still applies to titles.
    """
    url = ("https://www.pornpics.com/tags/%s/?offset=%d&limit=%d"
           % (urllib.parse.quote(tag), offset, limit))
    data, _ctype = fetch_bytes(url, timeout=25)
    text = data.decode("utf-8", "replace")
    items = []
    if offset > 0:
        try:
            payload = json.loads(text)
        except ValueError:
            log("pornpics %s offset %d: not JSON (%d bytes): %.200s"
                % (tag, offset, len(data), text[:200]))
            return []
        entries = payload if isinstance(payload, list) else payload.get("items", [])
        for it in entries:
            img = (it.get("t_url_460") or it.get("t_url") or "").strip()
            if not img or "/av/" in img:
                continue
            title = (it.get("desc") or it.get("title") or tag).strip()
            if blocked_text(title):
                continue
            items.append(("pp:" + img, title, img, url))
        if not items:
            log("pornpics %s offset %d: JSON empty (%d bytes): %.200s"
                % (tag, offset, len(data), text[:200]))
        return items
    seen_urls = set()
    for m in re.finditer(r"<img\b[^>]*>", text, re.IGNORECASE):
        tag_html = m.group(0)
        url_m = re.search(
            r'data-src="(https://cdni\.pornpics\.com/460/[^"]+?\.(?:jpg|jpeg|png))"',
            tag_html, re.IGNORECASE)
        if not url_m:
            url_m = re.search(
                r'src="(https://cdni\.pornpics\.com/460/[^"]+?\.(?:jpg|jpeg|png))"',
                tag_html, re.IGNORECASE)
        if not url_m:
            continue
        img = url_m.group(1)
        if img in seen_urls:
            continue
        seen_urls.add(img)
        alt_m = re.search(r'alt="([^"]*)"', tag_html, re.IGNORECASE)
        title = html.unescape(alt_m.group(1)).strip() if alt_m else tag
        if blocked_text(title):
            continue
        items.append(("pp:" + img, title, img, url))
    if not items:
        log("pornpics %s offset %d: HTML no images (%d bytes): %.200s"
            % (tag, offset, len(data), text[:200]))
    return items


def fetch_4chan(keywords):
    """4chan /s/ catalog scan. Returns [(guid, title, image_url, referer)].

    Picks threads whose subject matches a keyword and carries no blocked
    word, then takes image posts (jpg/png only, no webm/gif).
    """
    data, _ctype = fetch_bytes("https://a.4cdn.org/s/catalog.json", timeout=25)
    pages = json.loads(data.decode("utf-8", "replace"))
    picked = []
    for page in pages:
        for t in page.get("threads", []):
            sub = (t.get("sub") or "") + " " + (t.get("com") or "")
            low = re.sub(r"<[^>]+>", " ", sub).lower()
            if not any(k in low for k in keywords):
                continue
            if any(b in low for b in BLOCK_THREAD):
                continue
            picked.append(t)
            if len(picked) >= 3:
                break
        if len(picked) >= 3:
            break
    items = []
    for t in picked:
        try:
            tdata, _ctype = fetch_bytes(
                "https://a.4cdn.org/s/thread/%d.json" % t["no"], timeout=25)
            thread = json.loads(tdata.decode("utf-8", "replace"))
        except Exception as exc:  # noqa: BLE001 - one bad thread must not stop others
            log("4chan thread failed %s: %s" % (t.get("no"), exc))
            continue
        title = re.sub(r"<[^>]+>", " ", t.get("sub") or "").strip()
        count = 0
        for post in thread.get("posts", []):
            if count >= 8:
                break
            ext = (post.get("ext") or "").lower()
            if ext not in (".jpg", ".jpeg", ".png"):
                continue
            tim = post.get("tim")
            if not tim:
                continue
            img = "https://i.4cdn.org/s/%d%s" % (tim, ext)
            items.append(("4c:" + img, title, img, ""))
            count += 1
    return items


def _has_cjk(text):
    """True if text contains any CJK (Chinese/Japanese/Korean) char.

    Sogou/360 are web-wide search engines: even with a Chinese query
    they return Western pages (e.g. an English-titled yoga-pants gallery).
    Require a CJK character in the title so only Chinese pages pass.
    """
    return any("\u4e00" <= ch <= "\u9fff" or "\u3400" <= ch <= "\u4dbf"
               or "\u3040" <= ch <= "\u30ff" or "\uac00" <= ch <= "\ud7af"
               for ch in text)


def fetch_360(query, sn=0):
    """360 image search, clean JSON, no key. Returns [(guid, title, image_url, referer)].

    list[].img is the original URL (often a Tuchong direct image, whose
    CDN is not blocked even though tuchong.com itself is). width/height
    are in the item when present.
    """
    url = ("https://image.so.com/j?q=%s&sn=%d&pn=100"
           % (urllib.parse.quote(query), sn))
    data, _ctype = fetch_bytes(url, timeout=25)
    payload = json.loads(data.decode("utf-8", "replace"))
    items = []
    for it in payload.get("list", []) or []:
        img = (it.get("img") or "").strip()
        if not img:
            continue
        title = (it.get("title") or it.get("t") or query).strip()
        if blocked_text(title):
            continue
        if not _has_cjk(title):
            continue
        items.append(("360:" + img, title, img, "https://image.so.com/"))
    return items


def fetch_sogou(query, start=0):
    """Sogou image search. Returns [(guid, title, image_url, referer)].

    The JSON API returns {"info":"forbid"}, so parse the HTML page
    (pic.sogou.com/pics) where results are JSON embedded in the page.
    Prefer thumbUrl (CDN lizhicdn.search.qq.com) over oriPicUrl.
    """
    url = ("https://pic.sogou.com/pics?query=%s&mode=1&start=%d&xml_len=10"
           % (urllib.parse.quote(query), start))
    data, _ctype = fetch_bytes(url, timeout=25)
    text = data.decode("utf-8", "replace")
    thumbs = re.findall(r'"thumbUrl"\s*:\s*"([^"]+)"', text)
    titles = re.findall(r'"title"\s*:\s*"([^"]+)"', text)
    items = []
    for i, thumb in enumerate(thumbs):
        img = thumb.replace("\\/", "/").replace("\\u002F", "/").strip()
        if not img:
            continue
        title = ""
        if i < len(titles):
            title = titles[i].replace("\\/", "/").replace("\\u002F", "/").strip()
        if not title:
            title = query
        if blocked_text(title):
            continue
        if not _has_cjk(title):
            continue
        items.append(("sg:" + img, title, img, "https://pic.sogou.com/"))
    return items


def _scrape_album_images(list_url, link_re, img_re, idx, referer_base):
    """Fetch a list page, pick one album/set by idx, return its images.

    Returns (items, total_albums). Items are [(guid, title, image_url,
    referer)] with the album title (blocked titles are dropped).
    """
    data, _ctype = fetch_bytes(list_url, timeout=25)
    text = data.decode("utf-8", "replace")
    links = []
    seen_links = set()
    for m in re.finditer(link_re, text):
        href = m.group(1)
        if href in seen_links:
            continue
        seen_links.add(href)
        links.append(href)
    if not links:
        return [], 0
    pick = links[idx % len(links)]
    album_url = urllib.parse.urljoin(referer_base, pick)
    adata, _ctype = fetch_bytes(album_url, timeout=25)
    atext = adata.decode("utf-8", "replace")
    title = ""
    tm = re.search(r"<title[^>]*>(.*?)</title>", atext, re.IGNORECASE | re.DOTALL)
    if tm:
        title = re.sub(r"<[^>]+>", " ", tm.group(1)).strip()
        title = html.unescape(title)
    if not title or blocked_text(title):
        return [], len(links)
    items = []
    seen_imgs = set()
    for m in re.finditer(img_re, atext):
        img = m.group(1).replace("\\/", "/").strip()
        if not img or img in seen_imgs:
            continue
        seen_imgs.add(img)
        if not img.startswith("http"):
            img = "https:" + img if img.startswith("//") else img
        items.append(("al:" + img, title, img, album_url))
        if len(items) >= 10:
            break
    return items, len(links)


def fetch_pojiemima(brand, idx=0):
    """Pojiemima 尤物集 (Xiuren-family model sets). Returns [(guid, title, image_url, referer)].

    List /xr/<brand>/ -> album /xr/<brand>/<id>-....html -> images on
    tu01.top / tq.xr8.top. Set titles are filtered by blocked_text, so
    JK/school-themed sets are dropped.
    """
    base = "https://www.pojiemima.cn/"
    items, _total = _scrape_album_images(
        base + "xr/%s/" % urllib.parse.quote(brand),
        r'href="(/xr/%s/[^"]+?\.html)"' % re.escape(brand),
        r'((?:https?:)?//(?:[a-z0-9-]+\.)*(?:tu01\.top|tq\.xr8\.top)/[^"\'\s<>]+\.(?:jpg|jpeg|png))',
        idx, base)
    return [("pj:" + img, title, img, ref) for (_g, title, img, ref) in items]


def fetch_rosihui(brand, idx=0):
    """ROSI荟 model sets. Returns [(guid, title, image_url, referer)].

    Teams /teams/<brand> -> set /pics/<brand>-photo-... -> images on
    img.rosihui.org. Set titles are filtered by blocked_text.
    """
    base = "https://rosihui.org/"
    items, _total = _scrape_album_images(
        base + "teams/%s" % urllib.parse.quote(brand),
        r'href="((?:https://rosihui\.org)?/pics/[^"]+?)"',
        r'((?:https?:)?//(?:[a-z0-9-]+\.)*rosihui\.org/[^"\'\s<>]+\.(?:jpg|jpeg|png))',
        idx, base)
    return [("rh:" + img, title, img, ref) for (_g, title, img, ref) in items]


def fetch_wikimedia(category, gcmcontinue=None):
    """Wikimedia Commons category members. Returns [(guid, title, image_url, referer)].

    Uses the MediaWiki API (no key). Needs a descriptive bot
    User-Agent — a generic browser UA gets HTTP 429. Returns the
    original image URL (imageinfo url, no iiurlwidth). The caller
    passes the stored gcmcontinue token for pagination; the new token
    is returned as the second value (None when the list is exhausted).
    """
    base = ("https://commons.wikimedia.org/w/api.php?action=query"
            "&generator=categorymembers&gcmtitle=Category:%s"
            "&gcmtype=file&gcmlimit=50&prop=imageinfo"
            "&iiprop=url|size&format=json"
            % urllib.parse.quote(category))
    if gcmcontinue:
        base += "&gcmcontinue=" + urllib.parse.quote(gcmcontinue)
    data, _ctype = fetch_bytes(
        base, timeout=25,
        extra_headers={"User-Agent": "MuseImageBot/1.0 (Telegram image bot; operator contact via Muse)"})
    payload = json.loads(data.decode("utf-8", "replace"))
    items = []
    for pg in (payload.get("query") or {}).get("pages", {}).values():
        ii = ((pg.get("imageinfo") or [{}])[0])
        img = (ii.get("url") or "").strip()
        if not img:
            continue
        # Strip the ?utm_* tracking query the API appends, so the
        # extension check and the stored URL are the clean original.
        img = img.split("?")[0]
        low = img.lower()
        if not (low.endswith(".jpg") or low.endswith(".jpeg") or low.endswith(".png")):
            continue
        title = (pg.get("title") or "").replace("File:", "").strip()
        if blocked_text(title):
            continue
        # 2026-12-05 用户：不要推外国人。Wikimedia 文件名多是英文（如 Redhead），
        # 英文标题的基本是外国内容；只留中文标题的（中文模特的中文档名）。
        if not _has_cjk(title):
            continue
        items.append(("wc:" + img, title, img,
                      "https://commons.wikimedia.org/"))
    nxt = ((payload.get("continue") or {}).get("gcmcontinue"))
    return items, nxt


def fetch_wp_media(base_url, prefix, keyword, page=1, per_page=20):
    """WordPress media REST API (ISO Republic etc). Returns [(guid, title, image_url, referer)].

    source_url is the original image. No key/login.
    """
    url = ("%s/wp-json/wp/v2/media?per_page=%d&page=%d&search=%s"
           % (base_url.rstrip("/"), per_page, page,
              urllib.parse.quote(keyword)))
    data, _ctype = fetch_bytes(url, timeout=25)
    arr = json.loads(data.decode("utf-8", "replace"))
    items = []
    for it in arr or []:
        img = (it.get("source_url") or "").strip()
        if not img:
            continue
        title = ""
        t = it.get("title") or {}
        if isinstance(t, dict):
            title = (t.get("rendered") or "").strip()
        if not title:
            title = (it.get("slug") or keyword).strip()
        title = re.sub(r"<[^>]+>", " ", title).strip()
        title = html.unescape(title)
        if blocked_text(title):
            continue
        items.append((prefix + img, title, img, base_url))
    return items


def fetch_burst(topic, page=1):
    """Burst by Shopify topic page. Returns [(guid, title, image_url, referer)].

    Extracts burst.shopifycdn.com photo URLs and strips the ?width=
    resize param so the original is fetched. SFW stock (yoga/fitness/
    fashion); the CLIP filter decides what is a beautiful woman.
    """
    url = ("https://burst.shopify.com/%s?page=%d"
           % (urllib.parse.quote(topic), page))
    data, _ctype = fetch_bytes(url, timeout=25)
    text = data.decode("utf-8", "replace")
    items = []
    seen_urls = set()
    for m in re.finditer(
            r'https://burst\.shopifycdn\.com/photos/[^"\'\s<>]+\.jpg',
            text):
        img = m.group(0).split("?")[0].strip()
        if not img or img in seen_urls:
            continue
        seen_urls.add(img)
        items.append(("bu:" + img, topic, img,
                      "https://burst.shopify.com/"))
    return items


def fetch_xiurenwu(brand="xiuren", idx=0):
    """秀人屋 xiurenwu.com (Xiuren model sets). Returns [(guid, title, image_url, referer)].

    List /<brand>/ -> album /<brand>/<id>/ -> images on
    i5mt10.xiurenwu.com (2400px originals, ~20/album in static HTML).
    Set titles are filtered by blocked_text (incl. the /bololi/
    category, which is never crawled).
    """
    base = "https://www.xiurenwu.com/"
    items, _total = _scrape_album_images(
        base + "%s/" % urllib.parse.quote(brand),
        r'href="(/%s/\d+/?)"' % re.escape(brand),
        r'((?:https?:)?//i5mt10\.xiurenwu\.com/[^"\'\s<>]+\.(?:jpg|jpeg|png|webp))',
        idx, base)
    return [("xw:" + img, title, img, ref) for (_g, title, img, ref) in items]


def fetch_axiuren(idx=0):
    """Xiuren mirror axiuren.com. Returns [(guid, title, image_url, referer)].

    List / -> set /<id>.html -> images on img.ecmm.cc (WebP, 1440px).
    """
    base = "https://axiuren.com/"
    items, _total = _scrape_album_images(
        base,
        r'href="((?:https://axiuren\.com)?/\d+\.html)"',
        r'((?:https?:)?//img\.ecmm\.cc/[^"\'\s<>]+\.(?:webp|jpg|jpeg|png))',
        idx, base)
    return [("ax:" + img, title, img, ref) for (_g, title, img, ref) in items]


def fetch_xiuren(idx=0):
    """秀人网 xiuren.com 本站 (HTTP only, no HTTPS). Returns [(guid, title, image_url, referer)].

    List http://xiuren.com/ -> album /<id>.html -> images (generic pattern).
    NOTE: xiuren.com returns empty replies from datacenter IPs (tested 2026-12-04
    from the assistant VM: HTTP 000 / exit 52). This fetcher tests whether the
    Nodaroo container (Miami) can reach it. If it returns 0 items, the site
    blocks the container too and this source should be dropped.
    """
    base = "http://xiuren.com/"
    items, _total = _scrape_album_images(
        base,
        r'href="((?:https?://(?:www\.)?xiuren\.com)?/\d+\.html)"',
        r'((?:https?:)?//[^"\'\s<>]+\.(?:jpg|jpeg|png|webp))',
        idx, base)
    return [("xr:" + img, title, img, ref) for (_g, title, img, ref) in items]


def fetch_25384(brand="fanwai", idx=0):
    """尤物集 25384.cc (Xiuren sets, 10 free/set). Returns [(guid, title, image_url, referer)].

    List /xr/<brand>/ -> album /xr/<brand>/<id>.html -> images on
    tho.87653217.xyz (301 to tq.xr8.top). Same CMS family as Pojiemima.
    """
    base = "https://www.25384.cc/"
    items, _total = _scrape_album_images(
        base + "xr/%s/" % urllib.parse.quote(brand),
        r'href="(/xr/%s/[^"]+?\.html)"' % re.escape(brand),
        r'((?:https?:)?//(?:tho\.87653217\.xyz|tq\.xr8\.top)/[^"\'\s<>]+\.(?:jpg|jpeg|png))',
        idx, base)
    return [("y25384:" + img, title, img, ref) for (_g, title, img, ref) in items]


def _resolve_redirect_url(url, timeout=25):
    """Follow redirects and return the final URL without reading the body."""
    req = urllib.request.Request(url, headers=dict(UA))
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.geturl()


def fetch_random_api(kind):
    """One random Chinese-woman image from a no-key API. Returns [(guid, title, image_url, referer)].

    kind: eyabc (302 redirect), xxapi (JSON with data URL),
    sjimg (raw JPEG endpoint), btstu (HTTP entry, 302 redirect),
    atusu (raw WebP endpoint). Raw endpoints get a UUID guid since
    the endpoint URL is not stable per image.
    """
    if kind == "eyabc":
        final = _resolve_redirect_url(
            "https://api.eyabc.cn/api/picture/beauty")
        return [("ey:" + final, "eyabc", final, "https://api.eyabc.cn/")]
    if kind == "xxapi":
        data, _ctype = fetch_bytes(
            "https://api.lvxiaodong.com/api/meinvpic", timeout=25)
        payload = json.loads(data.decode("utf-8", "replace"))
        img = (payload.get("data") or "").strip()
        if not img:
            return []
        return [("xx:" + img, "xxapi", img, "https://api.lvxiaodong.com/")]
    if kind == "sjimg":
        img = "https://www.sjimg.com/img/woman"
        return [("sj:" + uuid.uuid4().hex, "sjimg", img,
                 "https://www.sjimg.com/")]
    if kind == "btstu":
        final = _resolve_redirect_url(
            "http://api.btstu.cn/sjbz/api.php?lx=meizi&method=mobile")
        return [("bt:" + final, "btstu", final, "http://api.btstu.cn/")]
    if kind == "atusu":
        img = "https://api.atusu.cn/img.php"
        return [("at:" + uuid.uuid4().hex, "atusu", img,
                 "https://api.atusu.cn/")]
    return []


def download_image(url, referer=None):
    """Download one image with a hard total deadline.

    A per-recv socket timeout is not enough: a trickling server can keep
    a read alive forever. Read in chunks and abort past the deadline so
    one slow CDN can never stall the whole run.
    """
    headers = dict(UA)
    if referer:
        headers["Referer"] = referer
    deadline = time.time() + 10
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=8) as resp:
        ctype = resp.headers.get_content_type()
        chunks = []
        total = 0
        while True:
            if time.time() > deadline:
                raise ValueError("download too slow (10s deadline)")
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_IMAGE_BYTES:
                raise ValueError("image too large: %d bytes" % total)
            chunks.append(chunk)
        data = b"".join(chunks)
    # Trust magic bytes, not the declared type: Duitang sometimes serves
    # HEIF, and Telegram photos only take real JPEG/PNG/WebP.
    if data[:3] == b"\xff\xd8\xff":
        return data, "image.jpg", "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return data, "image.png", "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return data, "image.webp", "image/webp"
    raise ValueError("not a JPEG/PNG image (content-type %s)" % ctype)


def _pip_install(args, timeout=900):
    # pip unpacks wheels in TMPDIR; in this container /tmp is a small
    # tmpfs (0.1 GB), so point it at a directory on the big disk instead
    # (the container reports 223 GB free on /home/container, yet pip
    # failed with "No space left on device" using the default /tmp).
    tmpdir = "/home/container/.tmp"
    os.makedirs(tmpdir, exist_ok=True)
    env = dict(os.environ)
    env["TMPDIR"] = tmpdir
    cmd = [sys.executable, "-m", "pip", "install", "--quiet",
           "--prefix", "/home/container/.local"] + args
    log("pip install: %s" % " ".join(args[:2]))
    proc = subprocess.run(cmd, timeout=timeout, env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if proc.returncode != 0:
        raise RuntimeError("pip install failed (%s): %s"
                           % (args[0], proc.stdout.decode("utf-8", "replace")[-500:]))
    # Packages installed after interpreter start are not on sys.path yet.
    user_site = site.getusersitepackages()
    if user_site and user_site not in sys.path:
        site.addsitedir(user_site)
        sys.path.insert(0, user_site)


def ensure_classifier():
    """Load the CLIP photo filter, installing torch/transformers first
    when missing. Returns a dict with model/processor/text features, or
    None when it cannot be set up (caller falls back to Tuchong +
    Wallhaven + 4chan).

    The text/image features are computed explicitly through
    text_model/vision_model + pooler_output + the projection heads.
    The get_text_features/get_image_features helpers return a raw model
    output object in this transformers version, and their shapes do not
    line up (earlier failures: 'no attribute norm', then a 1x512 vs
    768x512 matmul mismatch), so they are not used.
    """
    global _classifier, _classifier_tried
    if _classifier_tried:
        return _classifier
    _classifier_tried = True
    try:
        import shutil
        total, _used, free = shutil.disk_usage("/home/container")
        t2, _u2, f2 = shutil.disk_usage("/tmp")
        log("disk: /home/container total %.1f GB free %.1f GB; /tmp total %.1f GB free %.1f GB"
            % (total / 1e9, free / 1e9, t2 / 1e9, f2 / 1e9))
        if free < 2 * 1024 * 1024 * 1024:
            log("not enough free disk for torch install, skipping classifier")
            return None
    except Exception as exc:  # noqa: BLE001 - disk check is best-effort
        log("disk check failed: %s" % exc)
    try:
        import torch  # noqa: F401
        from transformers import CLIPModel, CLIPProcessor  # noqa: F401
    except ImportError:
        log("classifier deps missing, installing torch + transformers ...")
        try:
            _pip_install(["torch", "--index-url",
                          "https://download.pytorch.org/whl/cpu"])
            _pip_install(["transformers", "pillow"])
        except Exception as exc:  # noqa: BLE001 - fall back, do not kill the bot
            log("classifier install failed: %s" % exc)
            return None
        try:
            import torch  # noqa: F401
            from transformers import CLIPModel, CLIPProcessor  # noqa: F401
        except ImportError as exc:
            log("classifier still unavailable after install: %s" % exc)
            return None
    try:
        import torch
        from transformers import CLIPModel, CLIPProcessor
        from PIL import Image
        log("loading CLIP %s ..." % CLIP_MODEL)
        model = CLIPModel.from_pretrained(CLIP_MODEL)
        processor = CLIPProcessor.from_pretrained(CLIP_MODEL)
        model.eval()
        with torch.no_grad():
            text_inputs = processor(text=CLIP_LABELS, return_tensors="pt",
                                    padding=True)
            text_out = model.text_model(
                input_ids=text_inputs["input_ids"],
                attention_mask=text_inputs.get("attention_mask"))
            text_features = model.text_projection(text_out.pooler_output)
            text_features = text_features / text_features.norm(dim=-1, keepdim=True)
            # CLIP zero-shot needs the learned temperature: raw cosine
            # similarities are all near 0.2, so softmax over them is almost
            # uniform (~1/6) and nothing ever passes the threshold.
            logit_scale = float(model.logit_scale.exp().item())
        log("text features shape: %s" % (tuple(text_features.shape),))
        log("logit scale: %.1f" % logit_scale)
        _classifier = {
            "torch": torch,
            "model": model,
            "processor": processor,
            "text_features": text_features,
            "logit_scale": logit_scale,
            "Image": Image,
        }
        log("classifier ready")
        return _classifier
    except Exception as exc:  # noqa: BLE001 - fall back, do not kill the bot
        log("classifier load failed: %s" % exc)
        return None


MIN_SHARPNESS = 250.0  # raised 200 -> 250 on 2026-12-04 ~14:05 (user: premium only, reject low-quality/old images; the 2026-12-03 strict set used 300 and stalled the drip, so 250 is the middle ground)


def sharpness_score(image):
    """Laplacian variance: a technical blur measure. Low = blurry.

    Measured on a 200x200 grayscale copy. Calibrated 2026-12-03 on the
    user's example images: sharp photos score 600-950, the same photos
    with Gaussian blur score 30-77, and the dark/distorted photo he
    rejected scores ~50. Threshold 100 rejects blurry/unclear shots
    while keeping portraits with a soft (bokeh) background, whose sharp
    subject still yields a high variance. Returns None when numpy is
    unavailable (check skipped, not a failure).
    """
    try:
        import numpy as np
    except Exception:  # noqa: BLE001 - numpy missing means skip, not crash
        return None
    g = image.convert("L").resize((200, 200))
    a = np.asarray(g, dtype=np.float32)
    lap = (4 * a[1:-1, 1:-1] - a[:-2, 1:-1] - a[2:, 1:-1]
           - a[1:-1, :-2] - a[1:-1, 2:])
    return float(lap.var())


def classify_image(data):
    """CLIP zero-shot check plus a technical quality gate.

    Returns (accepted, top_label, prob).

    Quality standard (all must pass):
      1. Size: min dimension >= 500px.
      2. Sharpness: Laplacian variance >= 200 (blurry/unclear rejected).
      3. CLIP: label 0 "a photograph of a beautiful woman" must win
         with prob >= 0.3, and hard rejects: faceless >= 0.6,
         watermark >= 0.5, creepy >= 0.5, low-quality >= 0.5.
    Requires ensure_classifier() first.
    """
    clf = _classifier
    if clf is None:
        return False, "no-classifier", 0.0
    torch = clf["torch"]
    image = clf["Image"].open(io.BytesIO(data)).convert("RGB")
    w, h = image.size
    if min(w, h) < 500:
        return False, "too-small %dx%d" % (w, h), 0.0
    # Ingest gateway (2026-12-07): block long screenshots / text strips and
    # heavily-compressed junk before CLIP. Thresholds kept mild on purpose
    # (doc suggested 720px/80KB/0.45-2.4 — that would cut real volume;
    # tighten later only with measured per-source data).
    if len(data) < 25000:
        return False, "tiny-file %dB" % len(data), 0.0
    aspect = h / float(w)
    if aspect > 2.6 or aspect < 0.4:
        return False, "bad-aspect %.2f %dx%d" % (aspect, w, h), 0.0
    sharp = sharpness_score(image)
    if sharp is not None and sharp < MIN_SHARPNESS:
        return False, "blurry sharpness %.1f" % sharp, sharp
    inputs = clf["processor"](text=CLIP_LABELS, images=image,
                              return_tensors="pt", padding=True)
    with torch.no_grad():
        vis_out = clf["model"].vision_model(
            pixel_values=inputs["pixel_values"])
        image_features = clf["model"].visual_projection(vis_out.pooler_output)
        image_features = image_features / image_features.norm(dim=-1, keepdim=True)
        logits = (image_features @ clf["text_features"].T) * clf["logit_scale"]
        probs = torch.softmax(logits, dim=-1)[0]
    idx = int(torch.argmax(probs).item())
    prob = float(probs[idx].item())
    # Hard rejects. Label 10 (outfit snapshot) is competition only.
    # Label 11 (AI-generated) is a hard reject: the user said never push
    # AI images (2026-12-03, after an AI cheongsam photo slipped in via
    # Sogou/360). Tightened 2026-12-04 after TWO more AI images slipped
    # through overnight (a bikini photo with a visible 豆包AI watermark
    # and a green-cheongsam AI portrait): the 0.5 AI threshold was too
    # loose — real photos score near 0 on the AI label, so 0.30 is safe.
    # Watermark tightened 0.5 -> 0.40 the same day (the 豆包AI corner
    # watermark was not scoring 0.5). Faceless 0.6, creepy/low-quality
    # 0.5 unchanged (the 2026-12-03 strict set stalled the drip, so
    # only the AI/watermark gates move).
    # Tightened AGAIN 2026-12-04 ~11:29: a photorealistic AI bikini photo
    # (poolside, no visible watermark) slipped through the bot at 0.30 —
    # the user corrected that it was the BOT's image, not XHS. AI 0.30 ->
    # 0.20. Real photos score near 0 on the AI label, so 0.20 stays safe.
    # Anime/illustration added as hard rejects 2026-12-04 ~16:42: an anime
    # yoga-pants illustration slipped through — the old code only rejected
    # anime/illustration implicitly (label 0 must win), but CLIP can score
    # label 0 highest on a drawing. User: no anime style at all, only real
    # people. Threshold 0.20, same as the AI gate; real photos score near 0
    # on both labels.
    anime = float(probs[2].item())
    illustration = float(probs[3].item())
    faceless = float(probs[6].item())
    watermark = float(probs[7].item())
    creepy = float(probs[8].item())
    lowqual = float(probs[9].item())
    ai_gen = float(probs[11].item())
    tutorial = float(probs[12].item())
    elderly = float(probs[13].item())
    child = float(probs[14].item())
    if anime >= 0.20:
        return False, "anime %.2f" % anime, anime
    if illustration >= 0.20:
        return False, "illustration %.2f" % illustration, illustration
    if tutorial >= 0.30:
        return False, "tutorial %.2f" % tutorial, tutorial
    if faceless >= 0.6:
        return False, "faceless %.2f" % faceless, faceless
    if watermark >= 0.40:
        return False, "watermark %.2f" % watermark, watermark
    if creepy >= 0.5:
        return False, "creepy %.2f" % creepy, creepy
    if lowqual >= 0.5:
        return False, "low-quality %.2f" % lowqual, lowqual
    if ai_gen >= 0.20:
        return False, "ai-generated %.2f" % ai_gen, ai_gen
    if elderly >= 0.15:
        return False, "elderly %.2f" % elderly, elderly
    if child >= 0.15:
        return False, "child %.2f" % child, child
    return (idx == 0 and prob >= CLIP_ACCEPT_PROB), CLIP_LABELS[idx], prob


def _multipart(fields, files):
    boundary = "----tg%d" % int(time.time() * 1000)
    body = b""
    for key, value in fields.items():
        body += (
            "--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n"
            % (boundary, key, value)
        ).encode("utf-8")
    for name, filename, data, ctype in files:
        body += (
            "--%s\r\nContent-Disposition: form-data; name=\"%s\"; "
            'filename="%s"\r\nContent-Type: %s\r\n\r\n'
            % (boundary, name, filename, ctype)
        ).encode("utf-8")
        body += data + b"\r\n"
    body += ("--%s--\r\n" % boundary).encode("utf-8")
    return body, boundary


def send_photo(token, chat_id, photo, filename, ctype, caption):
    """Send one photo; return the Telegram message_id. Raises on failure."""
    fields = {"chat_id": chat_id, "caption": caption[:900]}
    files = [("photo", filename, photo, ctype)]
    body, boundary = _multipart(fields, files)
    url = "https://api.telegram.org/bot%s/sendPhoto" % token
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "multipart/form-data; boundary=%s" % boundary},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            result = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        try:
            result = json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:  # noqa: BLE001 - fall through to generic error
            result = {"ok": False, "description": "HTTP %s" % exc.code}
        if result.get("error_code") == 429:
            wait = int(result.get("parameters", {}).get("retry_after") or 10)
            log("rate limited, waiting %ss" % wait)
            time.sleep(wait + 1)
            return send_photo(token, chat_id, photo, filename, ctype, caption)
    if not result.get("ok"):
        raise RuntimeError("telegram error: %s" % result.get("description"))
    return (result.get("result") or {}).get("message_id")


def send_media_group(token, chat_id, photos):
    """Send 2-10 photos as one album message; return the message_ids.

    photos is [(photo_bytes, filename, ctype, caption)]. Only the first
    item carries a caption (Telegram shows just one caption per album).
    Raises on failure. Retries once after a 429.
    """
    media = []
    files = []
    for i, (photo, filename, ctype, caption) in enumerate(photos):
        name = "photo%d" % i
        item = {"type": "photo", "media": "attach://%s" % name}
        if i == 0 and caption:
            item["caption"] = caption[:900]
        media.append(item)
        files.append((name, filename, photo, ctype))
    fields = {"chat_id": chat_id, "media": json.dumps(media)}
    body, boundary = _multipart(fields, files)
    url = "https://api.telegram.org/bot%s/sendMediaGroup" % token
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "multipart/form-data; boundary=%s" % boundary},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            result = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        try:
            result = json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:  # noqa: BLE001 - fall through to generic error
            result = {"ok": False, "description": "HTTP %s" % exc.code}
        if result.get("error_code") == 429:
            wait = int(result.get("parameters", {}).get("retry_after") or 10)
            log("rate limited, waiting %ss" % wait)
            time.sleep(wait + 1)
            return send_media_group(token, chat_id, photos)
    if not result.get("ok"):
        raise RuntimeError("telegram error: %s" % result.get("description"))
    msgs = result.get("result") or []
    return [m.get("message_id") for m in msgs if m.get("message_id")]


def image_orientation(data):
    """Return 'h' for a landscape image (width > height), 'v' otherwise.

    Portrait and square images display fine on a phone, so only a
    clearly wider-than-tall image counts as landscape. Returns None
    when the dimensions can't be read (treated as portrait upstream).
    """
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            w, h = im.size
        return "h" if w > h else "v"
    except Exception:  # noqa: BLE001 - unreadable: don't block on orientation
        return None


def _dhash(data):
    """64-bit difference hash of image bytes (pure PIL, no new deps).

    The same picture re-hosted, re-compressed or slightly resized gives
    the same (or nearly the same) hash, while different pictures differ
    a lot. Used to catch duplicates that arrive under different URLs.
    Returns None when the bytes can't be decoded.
    """
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            im = im.convert("L").resize((9, 8))
            px = list(im.getdata())
        bits = 0
        for y in range(8):
            for x in range(8):
                bits = (bits << 1) | (1 if px[y * 9 + x] > px[y * 9 + x + 1] else 0)
        return bits
    except Exception:  # noqa: BLE001 - undecodable: no hash, not a dup
        return None


def _is_duplicate(hash_value, sent_hashes, max_dist=5):
    """True when hash_value is within max_dist bits of any sent hash."""
    if hash_value is None:
        return False
    for h in sent_hashes:
        if bin(hash_value ^ h).count("1") <= max_dist:
            return True
    return False


# Cross-channel dedup (2026-12-06, user: duplicate image still pushed).
# The bot only knew its own sent hashes, so a picture already pushed by
# XHS/Weibo/Xiuren (different hash stores on the Tencent server) could
# be re-pushed by the bot from a 360/Sogou search. A sync job merges the
# three server-side .pushed_hashes.json files into
# /home/container/.shared_hashes.json (JSON list of ints); the bot checks
# every candidate against that union too. The file is best-effort: if it
# is missing or unreadable the bot just falls back to its own store.
SHARED_HASHES_PATH = "/home/container/.shared_hashes.json"
_shared_hashes_cache = {"mtime": None, "hashes": set()}


def _load_shared_hashes():
    try:
        mtime = os.path.getmtime(SHARED_HASHES_PATH)
    except OSError:
        return set()
    if _shared_hashes_cache["mtime"] == mtime:
        return _shared_hashes_cache["hashes"]
    try:
        with open(SHARED_HASHES_PATH, encoding="utf-8") as f:
            data = json.load(f)
        hashes = {int(h) for h in data}
    except Exception:  # noqa: BLE001 - corrupt file: fall back to own store
        return set()
    _shared_hashes_cache["mtime"] = mtime
    _shared_hashes_cache["hashes"] = hashes
    return hashes


def send_items(items, cfg, state, drip):
    """Send accepted images one by one, a few minutes apart (drip mode).

    Every image passes the CLIP photo filter first; rejected images are
    marked seen so they are never retried. When the filter is unavailable,
    Duitang items are skipped (that source mixes anime/AI/posters) and
    only Tuchong + Wallhaven + 4chan run. An accepted image goes out
    immediately as a single photo (no link, caption is the keyword only),
    is marked seen, and its message_id is recorded; then the bot waits
    `drip` seconds before the next one, so the group gets a steady
    one-at-a-time stream instead of a 30-min batch. A send failure stops
    this pool (the image stays unmarked and retries later).
    Returns (sent, stopped).
    """
    seen = state["seen"]
    clf = _classifier
    # Cross-channel dedup: hashes already pushed by XHS/Weibo/Xiuren
    # (synced into .shared_hashes.json). Loaded once per pool.
    shared_hashes = _load_shared_hashes()
    sent = 0
    for guid, title, img_url, referer in items:
        if guid in seen:
            continue
        # 2026-12-05 用户：不要推外国人、不要推纯文字介绍。标题里一个中文字都没有的，
        # 基本是外国内容（英文标题如 Redhead），直接跳过。随机 API 的标题只是接口名
        #（eyabc/xxapi/sjimg/btstu/atusu），不算标题，放过。
        _RAPI_PREFIX = ("ey:", "xx:", "sj:", "bt:", "at:")
        if not guid.startswith(_RAPI_PREFIX) and not _has_cjk(title or ""):
            log("skip non-CJK title (foreign?): %s" % (title[:60] or guid[:60]))
            seen[guid] = 1
            save_state(state)
            continue
        # 2026-12-05 用户：标题带“欧美”的都不要（外国女人）。各抓取器虽已查
        # blocked_text，这里再兜底一次，漏网的标题到这里也被拦下。
        if blocked_text(title or ""):
            log("skip blocked title: %s" % (title[:60] or guid[:60]))
            seen[guid] = 1
            save_state(state)
            continue
        if clf is None and guid.startswith("dt:"):
            log("skip duitang without classifier: %s" % guid[:60])
            seen[guid] = 1
            save_state(state)
            continue
        try:
            photo, filename, ctype = download_image(img_url, referer or None)
        except Exception as exc:  # noqa: BLE001 - bad image, skip it for good
            log("download failed %s: %s" % (guid[:60], exc))
            seen[guid] = 1
            save_state(state)
            continue
        # Content dedup (2026-12-04, user: no duplicate images): the old
        # `seen` set only dedups by guid/URL, so the same picture from a
        # different source slipped through. A dHash of the pixels catches
        # it. Checked before CLIP so a dup never costs an inference.
        photo_hash = _dhash(photo)
        if _is_duplicate(photo_hash, state.get("sent_hashes") or []) or _is_duplicate(photo_hash, shared_hashes):
            log("skip duplicate image (dHash): %s" % guid[:50])
            seen[guid] = 1
            save_state(state)
            continue
        if clf is not None:
            try:
                ok, label, prob = classify_image(photo)
            except Exception as exc:  # noqa: BLE001 - a broken image is not a photo
                log("classify failed %s: %s" % (guid[:60], exc))
                seen[guid] = 1
                save_state(state)
                continue
            log("filter %s: %s %.2f" % (guid[:50], label, prob))
            if not ok:
                seen[guid] = 1
                save_state(state)
                continue
        # Orientation: portrait first. A landscape image goes out only
        # as an occasional one (after 8 portrait sends); if no portrait
        # images are available, a landscape one is skipped rather than
        # pushed to fill the slot.
        orient = image_orientation(photo)
        if orient == "h" and state.get("v_streak", 0) < 2:
            log("skip landscape (portrait streak %d): %s" % (state.get("v_streak", 0), guid[:50]))
            seen[guid] = 1
            save_state(state)
            continue
        try:
            mid = send_photo(cfg["bot_token"], cfg["chat_id"], photo, filename, ctype, title)
        except Exception as exc:  # noqa: BLE001 - channel/token problem: stop this pool
            log("send failed %s: %s" % (guid[:60], exc))
            break
        if mid:
            state["seen"][guid] = 1
            if photo_hash is not None:
                state.setdefault("sent_hashes", []).append(photo_hash)
            state["sent_ids"].append(mid)
            if orient == "h":
                state["v_streak"] = 0
            else:
                state["v_streak"] = state.get("v_streak", 0) + 1
            save_state(state)
            sent += 1
            log("sent: %s" % (title[:60] or guid[:60]))
            time.sleep(drip)
    return sent, False


def find_image_url(item):
    """Best-effort image extraction from one RSS item element."""
    ns = {"media": "http://search.yahoo.com/mrss/"}
    for media in item.findall("media:content", ns):
        url = media.get("url") or ""
        medium = (media.get("medium") or "").lower()
        if url and (medium == "image" or url.lower().split("?")[0].endswith(IMG_EXT)):
            return url
    for enc in item.findall("enclosure"):
        ctype = (enc.get("type") or "").lower()
        url = enc.get("url") or ""
        if url and (ctype.startswith("image/") or url.lower().split("?")[0].endswith(IMG_EXT)):
            return url
    for thumb in item.findall("media:thumbnail", ns):
        url = thumb.get("url") or ""
        if url:
            return url
    for link in item.findall("link"):
        href = (link.get("href") or "").strip()
        if href and href.lower().split("?")[0].endswith(IMG_EXT):
            return href
    for tag in ("description", "content:encoded"):
        el = item.find(tag)
        if el is not None and el.text:
            m = re.search(
                r"""src=["']([^"'\s<>]*?\.(?:jpg|jpeg|png|webp|gif))""",
                html.unescape(el.text),
                re.IGNORECASE,
            )
            if m:
                return m.group(1)
    for tag in ("link",):
        el = item.find(tag)
        if el is not None and el.text:
            url = el.text.strip()
            if url.lower().split("?")[0].endswith(IMG_EXT):
                return url
    return None


def parse_feed(data, base_url=None):
    """Return [(guid, title, image_url, page_link)] for items carrying an image."""
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return []
    items = []
    entries = list(root.iter("item"))
    entries += [e for e in root.iter() if e.tag == "entry" or e.tag.endswith("}entry")]
    for item in entries:
        guid_el = item.find("guid")
        if guid_el is None:
            guid_el = item.find("id")
        link_el = item.find("link")
        title_el = item.find("title")
        guid = ""
        if guid_el is not None and guid_el.text:
            guid = guid_el.text.strip()
        elif link_el is not None and link_el.text:
            guid = link_el.text.strip()
        title = ""
        if title_el is not None and title_el.text:
            title = html.unescape(title_el.text).strip()
        img = find_image_url(item)
        if guid and img:
            if base_url:
                img = urllib.parse.urljoin(base_url, img)
            page_link = ""
            if link_el is not None and link_el.text:
                page_link = link_el.text.strip()
            if not page_link:
                for link in item.findall("link"):
                    href = (link.get("href") or "").strip()
                    if href:
                        page_link = href
                        break
            items.append((guid, title, img, page_link))
    return items


def build_pool(cfg, state):
    """Fetch one mixed pool from all sources (one page/offset each).

    The state (duitang start, tuchong/wallhaven page, pornpics offset)
    advances on every call, so a second call in the same run fetches
    fresh candidates — that is the backfill path.
    Returns [(guid, title, image_url, referer)].
    """
    pool = []
    for keyword in cfg["duitang_keywords"]:
        start = int(state["dt_start"].get(keyword) or 0)
        try:
            items = fetch_duitang(keyword, start)
        except Exception as exc:  # noqa: BLE001 - one bad keyword must not stop others
            log("duitang failed %s: %s" % (keyword, exc))
            continue
        log("duitang %s start %d: %d items" % (keyword, start, len(items)))
        pool.extend(items[:5])
        state["dt_start"][keyword] = (start + 20) % 100
        save_state(state)
    # Tuchong REMOVED 2026-12-07: container IP blocked, always 0 items and
    # burned a fetch timeout every pool build. Revive only via a mainland /
    # residential egress route if one is ever set up.
    # Wallhaven REMOVED 2026-12-04 ~14:05 (user: no foreign women, Chinese
    # only). It was restored 2026-12-03 ("不是说一刀卡死") but the user
    # reversed that on 2026-12-04: foreign models are now excluded entirely.
    # Pornpics REMOVED 2026-12-07: age gate blocks the container and the
    # content skews foreign (user: no foreign women). Dead source.
    for feed_url in cfg["feeds"]:
        try:
            data, _ctype = fetch_bytes(feed_url)
            items = parse_feed(data, feed_url)
        except Exception as exc:  # noqa: BLE001 - one bad feed must not stop others
            log("feed failed %s: %s" % (feed_url, exc))
            continue
        log("feed %s: %d items with images" % (feed_url, len(items)))
        pool.extend(items[:4])
    # 4chan REMOVED 2026-12-04 ~14:05 (user: no foreign women, Chinese only).
    # It was restored 2026-12-03 but the user reversed that on 2026-12-04.
    # Korean allowed since 2026-12-07 (user rule change); other foreign
    # women still excluded.
    for query in list(cfg["sogou_queries"]) + ["韩国美女写真"]:
        start = int(state["sg_start"].get(query) or 0)
        try:
            items = fetch_sogou(query, start)
        except Exception as exc:  # noqa: BLE001 - one bad query must not stop others
            log("sogou failed %s: %s" % (query, exc))
            continue
        log("sogou %s start %d: %d items" % (query, start, len(items)))
        pool.extend(items[:8])
        state["sg_start"][query] = (start + 10) % 100
        save_state(state)
    for query in list(cfg["so360_queries"]) + ["韩国女星写真"]:
        sn = int(state["so360_sn"].get(query) or 0)
        try:
            items = fetch_360(query, sn)
        except Exception as exc:  # noqa: BLE001 - one bad query must not stop others
            log("360 failed %s: %s" % (query, exc))
            continue
        log("360 %s sn %d: %d items" % (query, sn, len(items)))
        pool.extend(items[:8])
        state["so360_sn"][query] = (sn + 100) % 1000
        save_state(state)
    for brand in cfg["pojiemima_brands"]:
        idx = int(state["pj_idx"].get(brand) or 0)
        try:
            items = fetch_pojiemima(brand, idx)
        except Exception as exc:  # noqa: BLE001 - one bad brand must not stop others
            log("pojiemima failed %s: %s" % (brand, exc))
            continue
        log("pojiemima %s idx %d: %d items" % (brand, idx, len(items)))
        pool.extend(items[:8])
        state["pj_idx"][brand] = idx + 1
        save_state(state)
    for brand in cfg["rosihui_brands"]:
        idx = int(state["rh_idx"].get(brand) or 0)
        try:
            items = fetch_rosihui(brand, idx)
        except Exception as exc:  # noqa: BLE001 - one bad brand must not stop others
            log("rosihui failed %s: %s" % (brand, exc))
            continue
        log("rosihui %s idx %d: %d items" % (brand, idx, len(items)))
        pool.extend(items[:8])
        state["rh_idx"][brand] = idx + 1
        save_state(state)
    # Wikimedia: Chinese categories only (user 2026-12-04 ~14:05, no foreign
    # women). The config may still list Bikini/Swimwear/Fitness — skip them.
    _WC_CHINESE_ONLY = {"Female_models_from_China", "Female_models_from_Taiwan",
                        "Female_models_from_Hong_Kong", "Women_in_cheongsam"}
    for cat in cfg["wikimedia_categories"]:
        if cat not in _WC_CHINESE_ONLY:
            continue
        cont = state["wc_cont"].get(cat)
        try:
            items, nxt = fetch_wikimedia(cat, cont)
        except Exception as exc:  # noqa: BLE001 - one bad category must not stop others
            log("wikimedia failed %s: %s" % (cat, exc))
            continue
        log("wikimedia %s: %d items" % (cat, len(items)))
        pool.extend(items[:5])
        state["wc_cont"][cat] = nxt
        save_state(state)
    # Burst + ISO Republic REMOVED 2026-12-04 ~14:05 (user: no foreign women,
    # Chinese only). They were restored 2026-12-03 but the user reversed
    # that on 2026-12-04.
    for brand in cfg["xiurenwu_brands"]:
        idx = int(state["xw_idx"].get(brand) or 0)
        try:
            items = fetch_xiurenwu(brand, idx)
        except Exception as exc:  # noqa: BLE001 - one bad brand must not stop others
            log("xiurenwu failed %s: %s" % (brand, exc))
            continue
        log("xiurenwu %s idx %d: %d items" % (brand, idx, len(items)))
        pool.extend(items[:8])
        state["xw_idx"][brand] = idx + 1
        save_state(state)
    try:
        items = fetch_axiuren(int(state.get("ax_idx") or 0))
    except Exception as exc:  # noqa: BLE001 - axiuren down must not stop the run
        log("axiuren failed: %s" % exc)
        items = []
    log("axiuren idx %d: %d items" % (int(state.get("ax_idx") or 0), len(items)))
    pool.extend(items[:8])
    state["ax_idx"] = int(state.get("ax_idx") or 0) + 1
    save_state(state)
    # xiuren.com REMOVED 2026-12-07: datacenter IP returns empty, never
    # confirmed working. Dead source (xiurenwu/axiuren cover this family).
    for brand in cfg["y25384_brands"]:
        idx = int(state["y25384_idx"].get(brand) or 0)
        try:
            items = fetch_25384(brand, idx)
        except Exception as exc:  # noqa: BLE001 - one bad brand must not stop others
            log("25384 failed %s: %s" % (brand, exc))
            continue
        log("25384 %s idx %d: %d items" % (brand, idx, len(items)))
        pool.extend(items[:8])
        state["y25384_idx"][brand] = idx + 1
        save_state(state)
    for kind in cfg["random_apis"]:
        try:
            items = fetch_random_api(kind)
        except Exception as exc:  # noqa: BLE001 - one bad API must not stop others
            log("random api failed %s: %s" % (kind, exc))
            continue
        log("random api %s: %d items" % (kind, len(items)))
        pool.extend(items[:1])
    return pool


def run_once(cfg, state, drip):
    """Process one pool: send each accepted image immediately, a few
    minutes apart (drip mode). Returns the number of images sent."""
    pool = build_pool(cfg, state)
    if not pool:
        return 0
    random.shuffle(pool)
    sent, _stopped = send_items(pool, cfg, state, drip)
    return sent


def check_token(token):
    """Verify the token with getMe; return the bot username. Raises on failure."""
    req = urllib.request.Request(
        "https://api.telegram.org/bot%s/getMe" % token, headers=UA
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        result = json.loads(resp.read().decode("utf-8", "replace"))
    if not result.get("ok"):
        raise RuntimeError("telegram getMe failed: %s" % result.get("description"))
    return result["result"].get("username")


def run_forever():
    cfg = load_config()
    username = check_token(cfg["bot_token"])
    log("bot @%s OK" % username)
    if cfg["delete_ids"]:
        for mid in cfg["delete_ids"]:
            ok = delete_message(cfg["bot_token"], cfg["chat_id"], mid)
            log("delete %s: %s" % (mid, "ok" if ok else "failed"))
        save_config_without_delete_ids()
    ensure_classifier()
    state = load_state()
    log(
        "started: %d feed(s) + %d duitang + %d tuchong + %d wallhaven + %d pornpics + %d 4chan keyword(s) + %d sogou + %d 360 + %d pojiemima + %d rosihui + %d wikimedia + %d burst + %d isorepublic + %d xiurenwu + %d 25384 + %d random apis, drip one photo every %d min, chat %s, filter %s (Chinese first; foreign models OK if good-looking/high-quality; AI rejected)"
        % (
            len(cfg["feeds"]),
            len(cfg["duitang_keywords"]),
            len(cfg["tuchong_tags"]),
            len(cfg["wallhaven_tags"]),
            len(cfg["pornpics_tags"]),
            len(cfg["chan4_keywords"]),
            len(cfg["sogou_queries"]),
            len(cfg["so360_queries"]),
            len(cfg["pojiemima_brands"]),
            len(cfg["rosihui_brands"]),
            len(cfg["wikimedia_categories"]),
            len(cfg["burst_topics"]),
            len(cfg["isorepublic_keywords"]),
            len(cfg["xiurenwu_brands"]),
            len(cfg["y25384_brands"]),
            len(cfg["random_apis"]),
            cfg["drip_minutes"],
            cfg["chat_id"],
            "on" if _classifier is not None else "OFF (duitang skipped)",
        )
    )
    drip = max(1, cfg["drip_minutes"]) * 60
    while True:
        try:
            sent = run_once(cfg, state, drip)
            if sent:
                log("pool done, sent %d" % sent)
            else:
                time.sleep(60)
        except Exception as exc:  # noqa: BLE001 - never die on a bad pool
            log("pool failed: %s" % exc)
            time.sleep(60)


if __name__ == "__main__":
    run_forever()
