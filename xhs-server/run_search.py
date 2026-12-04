# -*- coding: utf-8 -*-
"""服务器版搜索：只用 .env 里的 Cookie，过期就直接报失效，不扫码。
用法: ./venv/bin/python run_search.py [条数，默认21] [关键词，可选]
关键词不给时按 keyword_state.json 轮换（每次取下一个，用完一轮回到开头）；
给了就用给的词。轮换词库来自用户 2026-12-04 提供的 115 词小红书词库。
"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dotenv import load_dotenv
load_dotenv()
cookies = os.environ.get("COOKIES", "").strip()
if not cookies:
    print("EXPIRED: .env 里没有 COOKIES")
    sys.exit(2)
BASE = os.path.dirname(os.path.abspath(__file__))
def _default_count():
    # 2026-12-04: 服务器 crontab 模式下，条数读 search_count.conf（文件里只有一个数字），
    # 没有该文件则默认 21。带了命令行参数则以参数为准。
    try:
        with open(os.path.join(BASE, "search_count.conf"), encoding="utf-8") as f:
            return int(f.read().strip())
    except Exception:
        return 21
count = int(sys.argv[1]) if len(sys.argv) > 1 else _default_count()
STATE_FILE = os.path.join(BASE, "keyword_state.json")
DEFAULT_ROTATION = ["瑜伽裤穿搭", "健身穿搭", "美女", "黑色穿搭", "韩系穿搭", "旗袍", "连衣裙穿搭", "街拍", "瑜伽穿搭", "白色穿搭", "日系穿搭", "吊带裙穿搭", "性感辣妹", "跑步穿搭"]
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
try:
    from xhs_utils.xhs_auth import XHSUnifiedAuth
    from xhs_utils.common_util import init
    _c, base_path = init()
    auth = XHSUnifiedAuth.from_cookie(cookies)
    try:
        from spider.spider import Data_Spider
        Data_Spider(auth.pc).spider_some_search_note(keyword, count, base_path, save_choice="media-image", note_type=2)
        print("SEARCH_OK")
    except Exception as e:
        print("SEARCH_FAIL:", str(e)[:300])
        sys.exit(1)
    finally:
        try: auth.close()
        except Exception: pass
except Exception as e:
    print("SEARCH_FAIL:", str(e)[:300])
    sys.exit(1)
