# -*- coding: utf-8 -*-
"""服务器测试：用笔记本同步来的 Cookie 搜 5 条，看会不会触发风控。"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dotenv import load_dotenv
load_dotenv()
cookies = os.environ.get("COOKIES", "").strip()
if not cookies:
    print("NO_COOKIE")
    sys.exit(1)
try:
    from xhs_utils.xhs_auth import XHSUnifiedAuth
    from xhs_utils.common_util import init
    _c, base_path = init()
    auth = XHSUnifiedAuth.from_cookie(cookies)
    try:
        from spider.spider import Data_Spider
        Data_Spider(auth.pc).spider_some_search_note("美女", 5, base_path, save_choice="media-image", note_type=2)
        print("SERVER_OK")
    except Exception as e:
        print("SERVER_FAIL:", str(e)[:300])
    finally:
        try: auth.close()
        except Exception: pass
except Exception as e:
    print("SERVER_FAIL:", str(e)[:300])
