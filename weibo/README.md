# 微博图源（Weibo）
- 搜索：m.weibo.cn 移动端 API `api/container/getIndex`，关键词搜索。
- 必须用手机版 SUB Cookie（.weibo.cn 域）：电脑版 weibo.com 的 SUB 不认，会 302 到登录页
  （MediaCrawler issue #771 同款问题）。
- Cookie 存服务器 `~/weibo/.env`（WEIBO_SUB / WEIBO_SUBP），绝不进仓库。
- 风控：单账号单 IP、并发 1、间隔随机 3-6 秒、一天两轮（09:00/15:00）、
  每轮关键词 10 条 + 跟账号 10 条，共 20 条；
  遇 432/302/非 JSON 立即停并报“失效”。
- 过滤：最小边 >=500px、清晰度 >=250；CLIP（AI >=0.20 拒、
  动漫/插画 >=0.20 拒、美女标签须胜出且 >=0.35），与 Nodaroo 机器人同一套阈值；
  **水印不拒**（用户 2026-12-04：部分有水印也可以，只要图像质量高就行）。
  CLIP 需服务器装 torch CPU + transformers 4.44.2（install_clip.sh，用 hf-mirror；
  注意服务器 venv 的 Python 是 3.11.0rc1，transformers 5.x 会坏，必须钉 4.44.2）。
- 水印说明：微博图的水印是原图自带的（如 520yuewei.com 站点水印），换 large/mw2000
  尺寸去不掉，只能靠 CLIP 识别过滤；小红书 API 返回的是无水印原图，所以干净。
- 推送：复用加固版 push_to_tg.py（先记后删 + dHash 内容去重 + 原子写状态）。
- 定时：搜索 `0 9,15 * * *`（关键词 + 跟账号连跑，每次共 20 条）；
  推送 drip `0,20,40 9-22 * * * push_to_tg.py 1`（已开，每 20 分钟 1 条）。
- 跟账号：`accounts.json` 里的 10 个号轮流抓（魔镜衔拍、冷白街拍、蝌蚪街拍、
  一筒街拍、坏叔摄影、汤汤爱花钱、Shirley蓉姐、小房同学、美女模特频道、杨晨晨），
  账号模式 `run_search.py accounts 10`，状态在 `account_state.json` 里。
