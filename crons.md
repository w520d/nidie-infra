# 定时任务清单

> 2026-12-04 更新：小红书的搜索与推图已从智能体定时系统迁移到腾讯云服务器 crontab（见 README 第 5 节），
> 不再依赖任何智能体。make.fun、羊毛、AI 资讯三条仍需智能体后台循环，换智能体后按本文件重建。

## 服务器 crontab（腾讯云 `nidie的云`，用户 ubuntu）

```cron
# 小红书搜索：每天 09:00、15:00，条数读 search_count.conf（默认 21）
0 9,15 * * * cd /home/ubuntu/spider_xhs && ./venv/bin/python run_search.py >> /home/ubuntu/spider_xhs/logs/search.log 2>&1
# 小红书推图：每 20 分钟 1 条，09:00-22:40，每天 42 条
0,20,40 9-22 * * * cd /home/ubuntu/spider_xhs && ./venv/bin/python push_to_tg.py 1 >> /home/ubuntu/spider_xhs/logs/push.log 2>&1
# 一次性：2026-12-06 08:50 把每轮条数恢复为 21
50 8 6 12 * echo 21 > /home/ubuntu/spider_xhs/search_count.conf

# 微博搜索：每天 09:00、15:00，每次关键词 10 条 + 跟账号 10 条，共 20 条
0 9,15 * * * cd /home/ubuntu/weibo && /home/ubuntu/spider_xhs/venv/bin/python run_search.py >> logs/search.log 2>&1 && /home/ubuntu/spider_xhs/venv/bin/python run_search.py accounts 10 >> logs/search.log 2>&1
# 微博推图：每 20 分钟 1 条，09:00-22:40，每天最多 42 条
0,20,40 9-22 * * * cd /home/ubuntu/weibo && /home/ubuntu/spider_xhs/venv/bin/python push_to_tg.py 1 >> logs/push.log 2>&1

# 秀人套图抓取：每天 08:00、20:00，各整套抓 1 套（品牌轮换）
0 8,20 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python run_fetch.py 1 >> logs/fetch.log 2>&1
# 秀人推图：每 20 分钟 1 个 part，09:00-22:40
0,20,40 9-22 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python push_to_tg.py 1 >> logs/push.log 2>&1
```

- `search_count.conf`：文件里只有一个数字。2026-12-05 临时为 `11`（清掉 12-04 下午多下的约 20 条库存），
  2026-12-06 08:50 由上面第三条自动改回 `21`，之后每天恢复 21+21。
- 关键词轮换：14 词轮换表（瑜伽裤穿搭、健身穿搭、美女、黑色穿搭、韩系穿搭、旗袍、连衣裙穿搭、街拍、
  瑜伽穿搭、白色穿搭、日系穿搭、吊带裙穿搭、性感辣妹、跑步穿搭），状态在 `keyword_state.json` 里自动推进。
  2026-12-04 15:00 用了瑜伽裤穿搭，下一次是健身穿搭。
- 平衡：每天下载 42 条 = 每天推送 42 条。稳定后先提到每轮 50 条，再考虑多推。

## 微博（服务器 crontab，2026-12-04 晚）

- 搜索是两条命令连在一起：先 `run_search.py`（关键词轮换，10 条），再 `run_search.py accounts 10`
  （跟账号，10 条），两次结果都追加到同一个 `logs/search.log`。
  关键词轮换与小红书同一套 14 词表；跟账号是 `accounts.json` 里的 10 个号轮流抓
  （魔镜衔拍、冷白街拍、蝌蚪街拍、一筒街拍、坏叔摄影、汤汤爱花钱、Shirley蓉姐、
  小房同学、美女模特频道、杨晨晨），状态在 `account_state.json` 里自动推进。
- 搜索必须用手机版 SUB Cookie（`~/weibo/.env`），电脑版的不认；Cookie 失效时搜索会 302/432，
  停下来报“失效”，等用户重新拷 Cookie，不要自动重登。
- CLIP 必须装好才开推送（没装好会放行 AI 图）；水印不拒（用户已放开）。
- 推送与小红书同一节奏：每 20 分钟 1 条，09:00–22:40，每天最多 42 条。

## 秀人套图（服务器 crontab，2026-12-04 晚）

- 抓取：每天 08:00、20:00 各整套抓 1 套（`run_fetch.py 1`，品牌按
  xiuren/feilin/huayang/imiss/mfstar 轮换），一套约 100–130 张，翻 7–8 页，
  按 10 张切成 13–14 个 part 文件夹。
- 推图：每 20 分钟 1 个 part，09:00–22:40；一套约推 4–5 小时，每天 2 套约 26–28 个 part。
- 不需要登录、没有 Cookie 失效的问题；风控只有请求间隔（随机 3–6 秒、并发 1）。
- 去重：套图 id（set_state.json）+ 图片 URL（seen_urls.json）+ 推送时 dHash；
  同一套绝不抓第二遍、绝不推第二遍。
- 三条线的推图 crontab 时间完全重合（:00/:20/:40），各推各的队列、互不干扰；
  群里同一分钟最多同时收到 3 条消息。

## Cloudflare Worker 定时触发器（vercel-tokyo-relay）

| 触发器 | 作用 |
|---|---|
| `*/5 * * * *`（每 5 分钟） | 保活：ping 4 个 Vercel 源站（东京/新加坡/美国/德国）+ 迈阿密节点 |

在 Cloudflare 后台 → Workers → vercel-tokyo-relay → 设置 → 触发器里配置。

## 智能体后台循环（需智能体重建，服务器 crontab 做不了）

| 任务 | 频率 | 内容 | 选赛/筛选标准 |
|---|---|---|---|
| make.fun 循环 | 每 4 小时（00:57/04:57/08:57/12:57/16:57/20:57） | 按 SKILL.md 找赛、投稿 | 预计最终人数 < 800 且剩余 ≤ 24h；开放 < 2h 不进；代码类先看决胜指标、回测为负不交；每轮 0–3 个；**报名费禁** |
| 互联网羊毛搜集 | 每 6 小时（约 03:30/09:30/15:30/21:30） | 搜免费域名/VPS/AI 额度 | 只推核实过的、没推过的；注明有效期、要不要绑卡/实名、中国用户能不能用；推错主动更正 |
| 赚钱方法 + AI 资讯 | 每 6 小时 | 同上 | 同上 |

- 羊毛去重文件：`seen-wool.md`；赚钱/AI 去重文件：`seen-earn-ai.md`（都在原智能体工作区，换智能体后重建）。
- make.fun 账号：`plucky-lark-48-1652`，API Key 到 2026-12-24 到期。状态：40 个投稿，0 收益，
  下一个候选是 2026-12-04 20:00 开赛的太空探索游戏（$175，赛后 22:00 再评估）。
