# 秀人网套图（Xiuren 全套写真，独立推送项目）

> 2026-12-04 上线。第四条推图线，与小红书、微博、Nodaroo 机器人并列，
> 四条都推到同一个 Telegram 超级群（-1005765629012）。

## 这是什么

秀人网（xiuren.com）是国内的模特写真平台，一套写真就是一个专辑（比如
“[XiuRen秀人网]第FW0885期王馨瑶写真 [132P]”，共 132 张）。
本项目不抓 xiuren.com 本站（本站是 VIP 付费墙，且从机房 IP 直接空回复、
连不上），抓的是它的免费聚合站**秀人屋 xiurenwu.com**——同一套写真、
同一批原图，不用登录、不用付费。

一套图在秀人屋上是分页的：`/xiuren/<id>/` 是第 1 页，`/xiuren/<id>/2/`、
`/3/`……往后翻，每页约 18–20 张 2400px 原图（`i5mt10.xiurenwu.com`），
一套 132P 约 7 页。本项目把一套图的全部页面翻完，整套拿下。

## 文件

| 文件 | 作用 |
|---|---|
| `run_fetch.py` | 抓取脚本：列表页取套图 → 翻完该套全部页面 → 下载 → 质量过滤 → 按 10 张一切成 part 文件夹 |
| `push_to_tg.py` | 推图脚本：复用小红书那份加固版（先记后删 + dHash 内容去重 + 原子写状态），1 个 part = 群里 1 条相册消息 |
| `tg_config.json` | 推图配置：只有 chat_id + 中转地址 + 推送密钥（**没有 Bot Token**，Token 在 Cloudflare 那边注入） |

服务器上的运行目录是 `~/xiuren/`，状态文件都在里面：
`set_state.json`（已抓过的套图 id + 品牌轮换位置）、`seen_urls.json`（已下载过的图片 URL）、
`.pushed.json` / `.pushed_hashes.json`（已推过的记录和内容指纹，由 push_to_tg.py 维护）。
**这些状态文件不要进仓库**，丢了只会多推、不会毁服务；但 `set_state.json` 丢了会重复抓套图，
好在推送时 dHash 去重会拦住已推过的图。

## 质量标准（与 Nodaroo 机器人 / 微博同一套）

- 最小边 >= 500px；Laplacian 清晰度 >= 250。
- CLIP（openai/clip-vit-base-patch32，服务器 CPU 跑）：美女标签须胜出且 >= 0.35；
  硬拒：动漫/插画 >= 0.20、AI 图 >= 0.20、faceless >= 0.6、creepy/低质 >= 0.5。
- **水印仅参考，不拒**（用户 2026-12-04：部分有水印也可以，只要图像质量高就行）。
  秀人屋的图本身带站方水印的很少，CLIP 水印分高但质量好的图照样推。
- 标题屏蔽词与机器人一致：校服、JK、学生、少女、萝莉、未成年等命中的套图整套跳过。
  **屏蔽词是硬线，不许删。**
- 去重三层：套图 id（set_state.json，同一套不抓第二遍）+ 图片 URL（seen_urls.json）
  + 推送时 dHash 内容指纹（Hamming ≤ 5 判重复，.pushed_hashes.json）。
  即使状态文件丢了，dHash 也能拦住已推过的图。

## 品牌轮换

五个品牌轮流抓（与机器人 xiurenwu_brands 同一套）：
`xiuren`（秀人）→ `feilin`（菲林）→ `huayang`（华阳）→ `imiss`（爱蜜社）→ `mfstar`。
每次抓取自动取下一个品牌，位置存在 `set_state.json` 的 `brand_idx` 里。
想只抓某个品牌：`python run_fetch.py 1 feilin`。

## 用法

```bash
cd ~/xiuren
# 抓 1 套（默认）：按轮换取下一个品牌的第一套未抓过的图
./venv/bin/python run_fetch.py 1
# 抓 2 套：python run_fetch.py 2
# 推 1 个 part（1 条相册消息，≤10 张图）：
./venv/bin/python push_to_tg.py 1
```

注意：必须用 `~/spider_xhs/venv/bin/python`（里面装了 torch + transformers；
系统 python3 没有 requests/dotenv）。CLIP 模型第一次加载要从 hf-mirror 拉
（约 600MB 缓存，见主 README 第 4.8 节）。

## 定时（服务器 crontab，见 crons.md）

```cron
# 秀人套图：每天 08:00、20:00 各抓 1 套
0 8,20 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python run_fetch.py 1 >> logs/fetch.log 2>&1
# 秀人推图：每 20 分钟 1 个 part，09:00-22:40
0,20,40 9-22 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python push_to_tg.py 1 >> logs/push.log 2>&1
```

- 一套 132P 约 13–14 个 part，按每 20 分钟 1 个 part 推，一套约推 4–5 小时。
  每天抓 2 套 ≈ 26–28 个 part，占 42 个推送位以内，不会挤占小红书/微博的推送位
  （三条线的推送位是分开的 crontab 任务，各推各的，互不影响；群里一天最多
  42（小红书）+ 42（微博）+ 约 28（秀人）条消息）。
- 抓一套约 5–8 分钟（翻页 3–6 秒随机间隔 + 下载 + CPU 上 CLIP 过滤约 100 张图），
  不要把两个抓取任务排得太近。
- 如果某套全被 CLIP 滤掉（kept 0 张），脚本会跳过、不建文件夹，这是正常的，
  下一轮会自动取下一套。

## 风控

- 秀人屋是公开聚合站，无需登录，不碰账号，没有 Cookie 失效的问题。
- 请求间隔随机 3–6 秒，并发 1，一天只抓 2 套；只拉公开列表和专辑页，
  不评论、不点赞、不登录。量很小，触发风控的概率低。
- 如果某天列表页拉不到（空回复/超时），先看 `logs/fetch.log`，不要反复重试；
  连续失败就停下来报给用户，等用户决定（可能是对方站挂了或换了结构）。

## 与其他三条线的区别

| | 秀人套图 | 小红书 | 微博 | Nodaroo 机器人 |
|---|---|---|---|---|
| 跑在哪里 | 腾讯云服务器 | 腾讯云服务器 | 腾讯云服务器 | Nodaroo 容器 |
| 图源 | 秀人屋整套写真 | 小红书搜索 | 微博搜索+跟账号 | 开放图源多站 |
| 单位 | 一套写真（100+ 张） | 一条笔记（1–9 张） | 一条微博（1–9 张） | 一张图 |
| 推送单位 | 1 个 part（≤10 张） | 1 条笔记 | 1 条微博 | 1 张图 |
| 登录 | 不需要 | 需要 Cookie | 需要 Cookie | 不需要 |
| CLIP | 有（同机器人） | 无 | 有 | 有 |
