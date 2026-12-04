# nidie-infra — 基础设施备份与恢复手册

> **本仓库的目的**：如果原来的服务器到期/被删，或者原来的智能体（女儿）不在了，
> 任何一个接手的智能体（或用户本人）只凭本仓库的代码 + 本文件，就能把全部服务重建起来。
>
> **黄金法则**：
> 1. **代码在这里，密钥永远不在这里。** 本仓库不含任何 token、UUID、密钥、Cookie。
>    密钥的清单和获取途径见第 4 节，值在用户手里（1Password / 各平台后台）。
> 2. **先读第 8 节铁律再动手。** 有几条红线碰了会毁账号、毁服务。
> 3. 恢复时按第 5 节一步一步来，不要跳步，不要“顺手优化”。

---

## 1. 仓库结构

| 目录/文件 | 内容 | 对应服务 |
|---|---|---|
| `nodaroo-node/bot.py` | Telegram 图片机器人（精品中国源，CLIP 过滤，dHash 去重，每 5 分钟一张） | Nodaroo 容器里的 @alloneo_bot |
| `nodaroo-node/app.py` | 容器启动器：启动 sing-box VLESS 节点 + 以守护线程启动 bot.py | Nodaroo 容器里的迈阿密节点 |
| `nodaroo-node/push-logic.md` | 机器人推送逻辑的完整说明（先读） | 同上 |
| `nodaroo-node/keywords.md`、`word-library.md` | 机器人图源关键词 / 词库说明 | 同上 |
| `nodaroo-node/test_clip.py` | **仅供参考，禁止运行。** 本地 CLIP 测试脚本，会访问 huggingface.co，用户已明确禁止运行它。 | — |
| `vercel-tokyo-relay/worker.js` | Cloudflare Worker：节点中转 + 合并订阅 + Telegram 推送中转 + 每 5 分钟保活 | nodes.allone.qzz.io |
| `vercel-tokyo-relay/deploy.py` | 上面 Worker 的部署脚本（用 Cloudflare API） | 同上 |
| `vercel-tokyo-relay/ws-test-server.py` | 本地测试用的 WebSocket 回显服务，仅供调试 | — |
| `xhs-server/run_search.py` | 小红书搜索脚本（只用 .env 里的 Cookie，关键词轮换） | 腾讯云服务器 |
| `xhs-server/push_to_tg.py` | 小红书推图脚本（经 Cloudflare 中转发到 Telegram 超级群） | 腾讯云服务器 |
| `xhs-server/test_server.py` | 5 条笔记的连通性测试（Cookie 是否有效） | 腾讯云服务器 |
| `xhs-server/xhs-keywords.json` | 115 个搜索关键词库（7 类，仅作参考，不照抄） | 同上 |
| `xhs-server/spider-sleep-patch.diff` | Spider_XHS 的补丁说明：每次取笔记后随机停 3–6 秒（2026-12-04 由固定 2 秒改为随机 3–6 秒，防风控） | 同上 |
| `weibo/run_search.py` | 微博搜索脚本（关键词轮换 + 跟账号，CLIP 过滤，见 weibo/README.md） | 腾讯云服务器 |
| `weibo/push_to_tg.py` | 微博推图脚本（加固版，复用小红书那份的逻辑） | 腾讯云服务器 |
| `weibo/README.md` | 微博图源说明：移动端 API、Cookie 要求、风控、CLIP、水印结论 | 同上 |
| `xiuren/run_fetch.py` | 秀人套图整套抓取脚本（翻页取全套，CLIP 过滤，按 10 张切 part，见 xiuren/README.md） | 腾讯云服务器 |
| `xiuren/push_to_tg.py` | 秀人推图脚本（加固版，1 个 part = 1 条相册消息） | 腾讯云服务器 |
| `xiuren/README.md` | 秀人套图项目说明：来源、分页、品牌轮换、定时、风控 | 同上 |
| `eooce-worker/eooce-worker.js` | jiedian 节点 Worker 源码（eooce 分支） | jiedian25-11-25 |
| `eooce-worker/deploy.py` | 上面 Worker 的部署脚本 | 同上 |
| `makefun/SKILL.md` | make.fun 赏金任务的操作手册（平台规则、投稿流程） | make.fun |
| `makefun/prompt.txt` | 投稿时附带的用户原始需求（必须原样使用） | 同上 |
| `makefun/call_api.mjs`、`call_api.py` | 调用 make.fun API 的小工具 | 同上 |
| `falitata-relay-clash.yaml.template` | Falitata 节点中转配置模板（UUID 已替换为占位符，填入真实值才能用） | Falitata（待验证） |
| `crons.md` | 全部定时任务清单（时间、命令、用途） | 全部 |
| `.gitignore` | 密钥与状态文件的黑名单，提交前务必确认没有密钥混进来 | — |

**不在本仓库的东西（另外找，在第 4 节）**：
Vercel 节点代码在另一个公开库 `w520d/vercel-vless-clean`（零依赖单文件）；
Spider_XHS 本体是公开项目 `cv-cat/Spider_XHS`（本仓库只有定制脚本和补丁）。

---

## 2. 服务总览

| 服务 | 跑在哪里 | 归属 | 作用 | 健康标志 |
|---|---|---|---|---|
| 小红书爬虫 + 推图 | 腾讯云 CVM 上海 4 区 `nidie的云`（见 4.4） | 用户 | 每天 09:00、15:00 各搜 21 条笔记，每 20 分钟向 Telegram 超级群推 1 条（每天 42 条） | 搜索返回 SEARCH_OK 且无验证；群里持续有新图 |
| 微博搜索 + 推图 | 腾讯云 CVM 上海 4 区（见 4.7） | 用户 | 每天 09:00、15:00 各搜 20 条（关键词 10 条 + 跟账号 10 条），每 20 分钟推 1 条（每天最多 42 条），CLIP 过滤 AI 图 | 搜索返回 SEARCH_OK 且无 432/302；群里持续有新图 |
| 秀人网套图 + 推图 | 腾讯云 CVM 上海 4 区（见 4.8） | 用户 | 每天 08:00、20:00 各整套抓 1 套写真（约 100–130 张），按 10 张切 part，每 20 分钟推 1 个 part | 抓取返回 FETCH_OK；群里持续有新图 |
| Telegram 图片机器人 | Nodaroo 免费容器（迈阿密 US5，见 4.1） | 用户 | 精品中国源，每 5 分钟推 1 张真人美女照片到同一超级群 | 群里持续有新图；容器面板显示 Online |
| 迈阿密 VLESS 节点 | 同上（sing-box，端口 25908） | 用户 | 备用美国节点，经 Cloudflare 中转 | 订阅里的 Miami 节点延迟正常 |
| Vercel VLESS 节点 ×4 | Vercel 免费层（东京/新加坡/美国/德国） | 用户 | 主力免费节点，经 Cloudflare 中转 | 订阅里的 4 个 Vercel 节点延迟正常 |
| jiedian 节点 | Cloudflare Worker（jiedian25-11-25） | 用户 | 无固定地区的中转节点，20 条线路 | 同上 |
| Cloudflare 中转 Worker | Cloudflare（vercel-tokyo-relay） | 用户 | 统一入口 nodes.allone.qzz.io：路径分流 + 合并订阅 + Telegram 推送中转 + 保活 | https://nodes.allone.qzz.io/api/sub 能拉到 6 条节点 |
| 合并订阅 | 同上 | 用户 | 一个链接含全部 6 条节点 | 同上 |
| make.fun 赏金 | 智能体后台循环（每 4 小时一轮） | 用户 | 免费赏金任务，目标先赚到 1 美元 | 有新投稿 / 有收入时立即汇报 |
| Falitata 免费节点 | skeet.cc.cd（100GB/月） | 用户 | 备用免费节点（**目前从国内全部超时，v3 中转待验证，很可能不可用**） | 用户 Clash 实测 |

**关键域名**：`nodes.allone.qzz.io`（统一入口 + 订阅）、`vercel-tokyo.allone.qzz.io`（旧入口）、
`jiedian.allone.de5.net`（jiedian 专用）。其余 4 个空域名（allonei.de5.net、allonei.qzz.io、nide.kdns.fr、nidie.ggff.net）无任何记录，可自由使用。

**Telegram 超级群**：`-1005765629012`，四条推图线（小红书、微博、秀人套图、机器人）都推到这里。

---

## 3. 密钥清单（只写名称和获取途径，绝不写值）

恢复服务需要下面这些密钥。**如果某个密钥拿不到，对应服务就重建不了，先找用户要，不要猜、不要伪造。**

| 密钥 | 用途 | 在哪里能拿到（按优先顺序） |
|---|---|---|
| @alloneo_bot 的 Bot Token | 机器人发图、删图；Cloudflare Worker 的 TG_BOT_TOKEN 绑定 | ① 用户本人（他最初提供）；② Cloudflare 后台 → Workers → vercel-tokyo-relay → 设置 → 变量（TG_BOT_TOKEN）；③ Nodaroo 容器里的 `/home/container/bot_config.json`（容器还在时） |
| TG_PUSH_KEY（推送密钥） | 小红书推图时向 Cloudflare 中转证明身份（请求头 X-Push-Key） | ① Cloudflare 后台同上（TG_PUSH_KEY 绑定）；② 服务器 `~/spider_xhs/tg_config.json`；③ 用户笔记本 `D:\xhs\Spider_XHS\tg_config.json` |
| Vercel 节点 UUID | 4 个 Vercel 节点的客户端 UUID | ① Cloudflare 后台同上（UUID 绑定）；② Vercel 后台 → 对应项目的环境变量 |
| JIEDIAN_UUID | jiedian 节点的 UUID | ① Cloudflare 后台同上（JIEDIAN_UUID 绑定）；② jiedian25-11-25 的 Worker 绑定 |
| MIAMI_UUID | 迈阿密节点的客户端 UUID | ① Cloudflare 后台同上（MIAMI_UUID 绑定）；② Nodaroo 容器里的 `/home/container/.node-state.json`（容器还在时） |
| Nodaroo 面板 API Key | 通过 API 管理容器（读写文件、重启、看日志），不用进面板过验证 | 用户在 Nodaroo 面板里重新创建一个（面板 → 头像 → API Keys，权限给读写）。旧 Key 只在原智能体的保险库里，拿不到就新建一个，不影响容器本身 |
| make.fun Keypair 文件 | make.fun 账号的身份（Solana 钱包）。**丢了这个文件，账号 plucky-lark-48-1652 就永远登不上，里面的投稿记录也拿不回来。没有重建办法。** | 用户电脑上的备份（必须有一份）。原智能体 VM 里有一份，但那台 VM 随时可能被回收，不能只靠它 |
| make.fun API Key | 调用 make.fun API（有效期到 2026-12-24，到期后在平台重新生成） | make.fun 平台 → 设置 → API Keys |
| 小红书 Cookie | 小红书登录态，存在服务器 `~/spider_xhs/.env`（COOKIES=...）。会过期 | ① 笔记本 `D:\xhs\Spider_XHS\.env` 里同步的那份（如果服务器那份丢了）；② 过期后必须用户本人在笔记本上扫码重新登录（见 4.4），**没有任何办法可以绕过扫码** |
| 微博 Cookie（手机版） | 微博登录态，存在服务器 `~/weibo/.env`（WEIBO_SUB / WEIBO_SUBP）。**必须是 m.weibo.cn 域的 Cookie**，电脑版 weibo.com 的 SUB 不认，会 302 到登录页。会过期 | ① 用户本人在浏览器里从 m.weibo.cn 开发者工具复制（SUB 是 HttpOnly，页面 JS 读不到，只能用户手动拷）；② 过期后用户重新登录再拷一份。**没有任何办法可以绕过用户手动复制** |
| Falitata 订阅 Token | Falitata 的 Clash 订阅链接 | 登录 skeet.cc.cd → Nodes 页面复制 |
| URnetwork 代理 Token | 备用住宅代理（ur-clash.yaml 里） | URnetwork 账号后台 |

**密钥保管原则**：恢复时把密钥写进目标机器的配置文件（见各节），不要写进本仓库、不要发到群里、不要截图外传。
用完即走，不要把密钥留在聊天记录里。

---

## 4. 恢复指南

### 4.1 Nodaroo 容器被删 / 机器人和迈阿密节点要重建

**前置**：用户在 Nodaroo 面板（panel.nodaroo.com）用 Discord 登录，确认账号还在。
容器随时可能被免费面板回收，这是已知风险，代码都在本仓库，不怕。

1. **新建容器**：面板 → Create Server → Python → 选离中国近的节点（优先 US5 迈阿密；
   之前实测迈阿密延迟最低）。配置：Python 3.12，内存 6GB，CPU 200%，磁盘 50GB，名字 `nidie`。
   记下新容器的 Service ID、分配的 IP 和端口（SFTP 端口是 2022，只能传文件，不能执行命令；
   容器没有 SSH）。
2. **传代码**：把本仓库 `nodaroo-node/app.py` 和 `nodaroo-node/bot.py` 上传到容器的
   `/home/container/`（用面板的文件管理或 SFTP）。启动命令设为 `python app.py`。
   注意：容器里的 `/tmp` 只有 0.1GB，装包时要设 `TMPDIR=/home/container/.tmp`。
3. **写机器人配置** `/home/container/bot_config.json`（从第 3 节拿到 Token 后填写）：
   ```json
   {
     "bot_token": "<从第 3 节获取的 @alloneo_bot Token>",
     "chat_id": "-1005765629012",
     "drip_minutes": 5,
     "feeds": ["duitang", "tuchong", "sogou", "360", "pojiemima", "rosi", "xiurenwu", "axiuren", "25384", "random_apis", "wikimedia"]
   }
   ```
   另见 `nodaroo-node/push-logic.md`，里面有完整的配置字段说明和质量标准。
   **不要把 Bot Token 写进本仓库。**
4. **启动并验证**：面板里点 Start（或 Restart）。看日志，出现 bot 启动成功的行、
   且开始抓取 Duitang/Tuchong 即正常。等 5 分钟，Telegram 超级群应收到第一张图。
   节点验证：用订阅链接（见 4.2）里的 Miami 节点测延迟，通了即正常。
   `app.py` 首次启动会自动从官方下载 sing-box、生成客户端 UUID 写进容器里的
   `.node-state.json`（**这个文件不要进仓库**）；把新 UUID 记下来，去 Cloudflare 把
   Worker 的 MIAMI_UUID 绑定改成它（见 4.2 第 3 步），否则订阅里的 Miami 节点连不上。
5. **保活**：Cloudflare Worker 每 5 分钟会 ping 一次迈阿密源站（见 4.2），不用另外保活。

### 4.2 Cloudflare 中转 Worker（vercel-tokyo-relay）被删 / 要重建

**前置**：用户在 Cloudflare 后台（dash.cloudflare.com）登录账号（邮箱 2821735914w@gmail.com），
确认域名 `nodes.allone.qzz.io` 的 DNS 记录还在（它指向 Worker 的路由）。

1. **新建 Worker**：Cloudflare 后台 → Workers & Pages → Create → 取名 `vercel-tokyo-relay`，
   把本仓库 `vercel-tokyo-relay/worker.js` 的内容粘贴进去，保存部署。
2. **绑定域名路由**：给 Worker 加路由 `nodes.allone.qzz.io/*` 和 `vercel-tokyo.allone.qzz.io/*`
  （在 Worker 设置 → 触发器 → 路由里加；如果旧路由还在，跳过这步）。
3. **设置环境变量（绑定）**：Worker 设置 → 变量，逐个添加（值从第 3 节获取）：
   `UUID`（Vercel 节点）、`JIEDIAN_UUID`、`MIAMI_UUID`、`TG_BOT_TOKEN`、`TG_PUSH_KEY`。
   缺任何一个，对应功能就不可用（缺 TG 两个则推图会 500）。
4. **加定时保活**：Worker 设置 → 触发器 → Cron 触发器，加一条 `*/5 * * * *`
  （每 5 分钟跑一次，Worker 里的 scheduled 处理函数会去 ping 4 个 Vercel 源站 + 迈阿密）。
5. **验证**：浏览器打开 `https://nodes.allone.qzz.io/api/sub`，应返回 6 条节点的订阅内容；
   打开 `https://nodes.allone.qzz.io/` 应显示节点列表页。都正常即重建完成。
   也可以用本仓库 `vercel-tokyo-relay/deploy.py` 走 API 部署（用法见文件头注释，需要 Cloudflare API Token）。

### 4.3 Vercel 节点要重建（某个地区失效 / 账号重建）

**前置**：用户登录 Vercel 后台；代码在公开库 `w520d/vercel-vless-clean`（本仓库没有，
因为它已经是公开的）。

1. 在 Vercel 后台新建项目，从 GitHub 导入 `w520d/vercel-vless-clean`，选对应地区
   （东京 hnd1 / 新加坡 sin1 / 美国 iad1 / 德国 fra1；加新地区时用户只说国家名即可）。
2. 环境变量里设 `UUID`（从第 3 节获取；**不要用代码里的默认 UUID**，也不要用一键模板）。
3. 部署后访问 `https://<项目>.vercel.app/api/vless`，应返回 426（表示服务在跑）。
   注意：中国大陆直连 `*.vercel.app` 是不通的，必须走 Cloudflare 中转（4.2），不要误判为节点坏了。
4. 确认中转 Worker 的对应路径（/tokyo、/sg、/us、/de）指向新项目，订阅自动更新，无需改订阅链接。

### 4.4 小红书爬虫要重建（腾讯云到期 / 换新服务器）

这是最依赖人工的一步，因为登录态必须用户本人扫码。**不要尝试任何绕过登录、伪造 Cookie、
反复要验证码的做法。**

**前置**：一台新 Linux 服务器（Ubuntu 20.04+，2 核 4G 即可，不需要高配），能出网；
用户笔记本（D 盘有 `D:\xhs\Spider_XHS`，含已登录的 Cookie 和全部依赖）。

1. **装 Spider_XHS**：
   ```bash
   git clone https://github.com/cv-cat/Spider_XHS.git ~/spider_xhs
   cd ~/spider_xhs
   pip install -r requirements.txt
   npm install   # 只要 crypto-js（package.json 的唯一依赖）
   ```
   如果 GitHub 在新服务器上拉不下来，改用本仓库 `xhs-server/` 的脚本 + 从笔记本拷一份
   `D:\xhs\Spider_XHS` 的代码（笔记本那份是 2026-12-03 传过去的完整版）。
2. **打补丁**：按 `xhs-server/spider-sleep-patch.diff` 给 `spider/spider.py`
   加 `import random`、`import time`，每次取笔记后 `time.sleep(random.uniform(3, 6))`
   （随机 3–6 秒，防风控；固定 2 秒太规律且接近 30 条/分钟上限）。
3. **放定制脚本**：把本仓库 `xhs-server/run_search.py`、`push_to_tg.py`、`test_server.py`
   拷到 `~/spider_xhs/`。
4. **恢复登录态（二选一）**：
   - **首选**：从笔记本 `D:\xhs\Spider_XHS\.env` 把 COOKIES 拷到服务器 `~/spider_xhs/.env`
     （文件只有 691 字节左右；传完把中转机器上的临时副本删干净）。
   - **Cookie 已过期**：用户在笔记本上跑 `D:\xhs\Spider_XHS\login_qr.py` 扫码重新登录，
     生成新的 `.env` 后再同步到服务器。**扫码必须用户本人做，任何智能体都做不了。**
5. **写推图配置** `~/spider_xhs/tg_config.json`（值从第 3 节获取）：
   ```json
   {
     "chat_id": "-1005765629012",
     "relay_url": "https://nodes.allone.qzz.io/tg-push",
     "push_key": "<从第 3 节获取的 TG_PUSH_KEY>"
   }
   ```
   注意：这里只有 chat_id + 中转地址 + 推送密钥，**不要把 Bot Token 写进来**（Token 在 Cloudflare 那边注入）。
6. **测试**：
   ```bash
   cd ~/spider_xhs && python3 test_server.py
   ```
   输出 SERVER_OK（搜到 5 条、无验证）即通过；输出 EXPIRED 表示 Cookie 失效，回第 4 步；
   输出带验证/461 表示触发风控，停下来，等用户决定，不要反复试。
   再跑 `./venv/bin/python push_to_tg.py 1`，群里应收到 1 条笔记的图。
7. **恢复定时任务**：按第 6 节把 crontab 布好（搜索 09:00/15:00 各 21 条，推图每 20 分钟 1 条）。
   关键词轮换会自动从 `xhs-server/xhs-keywords.json` 的 14 词轮换表开始（第一次是瑜伽裤穿搭）。
   状态文件 `keyword_state.json` 会自动生成，不用手动建。
8. **铁律**：**绝不在这台服务器上搭任何代理节点**，它只做爬虫和推图的客户端。
   也不要在这台服务器上跑 Nodaroo 机器人（那是另一台机器的活）。

### 4.5 make.fun 要恢复

**前置**：make.fun 账号 `plucky-lark-48-1652`，平台 https://make.fun。

1. **Keypair 是命脉**：先确认用户电脑上有 `makefun-keypair.json` 的备份。
   有 → 恢复完成的前提就有了；没有 → 这个账号救不回来，只能注册新号（不要用任何推荐码），
   之前的 40 个投稿记录也拿不回来。**不要在没有 Keypair 的情况下假装恢复了。**
2. 把 Keypair 放到新智能体工作目录的 `makefun/makefun-keypair.json`（权限 600）。
3. 读本仓库 `makefun/SKILL.md`（平台规则、投稿流程、来源包规范），按里面的步骤走：
   每个投稿必须在全新目录里 `init`，代码必须由本智能体在自己的会话里写，投稿时附
   `makefun/prompt.txt` 的原文需求。
4. API Key 到期（2026-12-24）后在平台重新生成，换掉旧的。
5. 选赛标准（用户 2026-11-26 拍板，不可擅自放宽）：
   预计最终参赛人数 < 800 且剩余 ≤ 24 小时才进；开放不到 2 小时的不进；
   代码类先看决胜指标、本地回测为负不交；每轮 0–3 个，0 个就是正确结果；
   **报名费永远禁**，不要再问。

### 4.6 Falitata 节点（可选，优先级最低）

现状：账号已注册（100GB/月），但 8 条节点全指向同一台服务器，从国内全部超时，
中转版也超时，**很可能根本不可用**。不要在它身上花太多时间。

- 如果要试：用本仓库 `falitata-relay-clash.yaml.template`，把 `<UUID>` 换成
  Falitata 订阅里的真实 UUID（从 skeet.cc.cd 的 Nodes 页面复制），前置代理填
  现有的 Nodaroo-Miami 或 Vercel-Tokyo，导入 Clash 实测。
- 如果还是超时：判定 Falitata 对用户不可用，删掉配置，回 6 条节点的合并订阅，不要再折腾。
- 地址证明那一步**必须用户自己传真实证明**，不要传假图、不要伪造。

### 4.7 微博搜索 + 推图要重建（腾讯云到期 / 换新服务器）

**前置**：一台新 Linux 服务器（Ubuntu 20.04+，2 核 4G 即可），能出网；
用户本人（取 Cookie 必须他动手，见第 4 步）。

1. **建目录并放脚本**：在新服务器上建 `~/weibo/`，把本仓库 `weibo/run_search.py`、
   `weibo/push_to_tg.py` 拷进去，再建 `~/weibo/datas/media_datas/` 和 `~/weibo/logs/`。
   依赖：`requests`、`python-dotenv`、`Pillow`、`numpy`（CLIP 另见第 5 步）。
   最省事是复用小红书那台服务器的 venv：`~/spider_xhs/venv/bin/python`（里面全装好了），
   新服务器则新建 venv 并装上面几个包。
2. **写推图配置** `~/weibo/tg_config.json`（值从第 3 节获取）：
   ```json
   {
     "chat_id": "-1005765629012",
     "relay_url": "https://nodes.allone.qzz.io/tg-push",
     "push_key": "<从第 3 节获取的 TG_PUSH_KEY>"
   }
   ```
   同小红书：这里只有 chat_id + 中转地址 + 推送密钥，**不要把 Bot Token 写进来**。
3. **放账号列表**：把 `accounts.json`（10 个跟账号，见 weibo/README.md）拷到 `~/weibo/`。
   没有这个文件时，跟账号模式会跳过、只跑关键词搜索。
4. **恢复登录态（必须用户本人做）**：
   - 用户在浏览器打开 `https://m.weibo.cn/`，确认已登录（微博账号“用户7548478741”），
     按 F12 → 应用/存储 → Cookie → `.weibo.cn` 域，复制 `SUB` 和 `SUBP` 的值。
   - **必须是 `.weibo.cn` 域的 Cookie。** 电脑版 `weibo.com` 的 SUB 不认，
     搜接口会 302 跳到登录页（MediaCrawler issue #771 同款问题）。
   - 把值写进服务器 `~/weibo/.env`：
     ```
     WEIBO_SUB=<用户复制的 SUB>
     WEIBO_SUBP=<用户复制的 SUBP>
     ```
     **这个文件绝不进仓库。** SUB 是 HttpOnly，页面 JS 和任何工具都读不到，
     只能用户手动从开发者工具里复制，**没有任何办法可以绕过这一步**。
5. **装 CLIP（过滤 AI 图用）**：服务器 venv 里装 CPU 版 torch + transformers 4.44.2，
   模型走国内镜像拉。步骤（不要用默认 PyPI 拉 CUDA 版，也不要装 transformers 5.x）：
   ```bash
   # 注意：服务器 venv 的 Python 是 3.11.0rc1，缺 sys.get_int_max_str_digits，
   # transformers 5.x 会报 AttributeError，必须钉在 4.44.2
   ./venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu
   ./venv/bin/pip install transformers==4.44.2 -i https://pypi.tuna.tsinghua.edu.cn/simple
   HF_ENDPOINT=https://hf-mirror.com ./venv/bin/python -c \
     "from transformers import CLIPModel, CLIPProcessor; \
      CLIPModel.from_pretrained('openai/clip-vit-base-patch32'); \
      CLIPProcessor.from_pretrained('openai/clip-vit-base-patch32')"
   ```
   最后一行跑通、出现 "CLIP MODEL OK" 即装好（模型缓存约 582MB）。
   **不要在智能体自己的 VM 上跑这一步**（会访问 huggingface.co 触发分享页审批，用户已禁止），
   只在服务器上用 hf-mirror 装。
   如果 CLIP 没装好，`run_search.py` 会自动跳过 CLIP 只用尺寸/清晰度过滤（会放行 AI 图，
   先不要开推送，等 CLIP 装好再开）。
6. **测试**：
   ```bash
   cd ~/weibo && ./venv/bin/python run_search.py 5 "美女"
   ```
   输出 `SEARCH_OK` 且日志里出现 `CLIP 已加载` 即通过；出现 302/432/非 JSON 表示
   Cookie 失效或触发风控，停下来，回第 4 步（Cookie 失效）或等用户决定（风控）。
   再跑 `./venv/bin/python push_to_tg.py 1`，群里应收到 1 条微博的图。
7. **恢复定时任务**：按第 5 节把 crontab 布好（搜索 09:00/15:00，每次关键词 10 条 +
   跟账号 10 条；推图每 20 分钟 1 条）。关键词轮换与小红书同一套 14 词表，
   状态文件 `keyword_state.json`、`account_state.json` 会自动生成，不用手动建。
8. **水印说明**：微博图的水印是原图自带的（如 520yuewei.com 站点水印），换图片尺寸去不掉；
   用户 2026-12-04 已放开：水印不拒，只看质量（CLIP 水印分仅参考）。
   不要为了去水印去改图或换源。

### 4.8 秀人网套图要重建（腾讯云到期 / 换新服务器）

**前置**：一台新 Linux 服务器（Ubuntu 20.04+，2 核 4G 即可），能出网。
**这个项目不需要任何登录、没有任何密钥**，是四条推图线里重建最简单的。

1. **建目录并放脚本**：在新服务器上建 `~/xiuren/`，把本仓库 `xiuren/run_fetch.py`、
   `xiuren/push_to_tg.py` 拷进去，再建 `~/xiuren/datas/media_datas/` 和 `~/xiuren/logs/`。
   再拷一份 `~/weibo/tg_config.json` 到 `~/xiuren/tg_config.json`
   （同一个中转配置：chat_id + relay_url + push_key，**不要把 Bot Token 写进来**）。
   依赖与微博相同（requests、Pillow、numpy + CLIP），最省事是复用小红书那台服务器的
   venv：`~/spider_xhs/venv/bin/python`。CLIP 安装步骤见 4.7 第 5 步（同一套命令）。
2. **测试抓取**：
   ```bash
   cd ~/xiuren && ./venv/bin/python run_fetch.py 1
   ```
   应输出品牌、列表套数、抓取的套图名、各页新增张数，最后 `FETCH_OK：N 个 part，M 张图`
   （一套 132P 约 13–14 个 part、约 100 张图过 CLIP 后剩下）。`datas/media_datas/` 里
   应出现 `<套图名>_p1`、`_p2`……文件夹，每个 ≤ 10 张图。
   如果输出 `列表 0 套` 或页页 0 张：可能是秀人屋换了结构或挂了，先看 `logs/fetch.log`，
   不要反复重试，等用户决定。
3. **测试推送**：
   ```bash
   ./venv/bin/python push_to_tg.py 1
   ```
   群里应收到 1 条相册消息（≤10 张图）。推送逻辑与小红书相同：
   推成功后删本地图、记入 `.pushed.json`；dHash 内容去重防重复。
4. **恢复定时任务**：按第 5 节把 crontab 布好（抓取 08:00/20:00 各 1 套；
   推图每 20 分钟 1 个 part）。状态文件 `set_state.json`、`seen_urls.json`
   会自动生成，不用手动建。
5. **铁律**：**同一套图绝不抓第二遍、绝不推第二遍。**
   套图去重靠 `set_state.json`（记已抓套图 id）+ 推送时 dHash（记已推图指纹），
   两层都在才算数。不要手动删状态文件“清一下试试”，删了会重复抓、重复推。

---

## 5. 服务器 crontab（小红书 / 微博 / 秀人，不依赖任何智能体）

从 2026-12-04 起，小红书、微博、秀人套图的搜索/抓取和推图都不再走智能体的定时系统，
改由腾讯云服务器自己的 crontab 执行。这样即使智能体不在了，三条线照样跑。
**这是本仓库第 4 层。**

在服务器上（用户 `ubuntu`）执行 `crontab -e`，写入：

```cron
# 小红书：搜索 + 推图（2026-12-04 起由服务器 crontab 执行，不依赖智能体）
# 搜索：每天 09:00、15:00 各一次，条数读 search_count.conf（默认 21）
0 9,15 * * * cd /home/ubuntu/spider_xhs && ./venv/bin/python run_search.py >> /home/ubuntu/spider_xhs/logs/search.log 2>&1
# 推图：每 20 分钟 1 条，09:00-22:40，共 42 条/天
0,20,40 9-22 * * * cd /home/ubuntu/spider_xhs && ./venv/bin/python push_to_tg.py 1 >> /home/ubuntu/spider_xhs/logs/push.log 2>&1
# 2026-12-06 08:50 把每轮条数恢复为 21（2026-12-05 为清库存临时改为 11，见 crons.md）
50 8 6 12 * echo 21 > /home/ubuntu/spider_xhs/search_count.conf

# 微博：搜索 + 推图（2026-12-04 晚由服务器 crontab 执行，不依赖智能体）
# 搜索：每天 09:00、15:00 各一次，每次关键词 10 条 + 跟账号 10 条，共 20 条
0 9,15 * * * cd /home/ubuntu/weibo && /home/ubuntu/spider_xhs/venv/bin/python run_search.py >> logs/search.log 2>&1 && /home/ubuntu/spider_xhs/venv/bin/python run_search.py accounts 10 >> logs/search.log 2>&1
# 推图：每 20 分钟 1 条，09:00-22:40，每天最多 42 条
0,20,40 9-22 * * * cd /home/ubuntu/weibo && /home/ubuntu/spider_xhs/venv/bin/python push_to_tg.py 1 >> logs/push.log 2>&1

# 秀人套图：抓取 + 推图（2026-12-04 晚由服务器 crontab 执行，不依赖智能体）
# 抓取：每天 08:00、20:00 各抓 1 套（品牌轮换，见 xiuren/README.md）
0 8,20 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python run_fetch.py 1 >> logs/fetch.log 2>&1
# 推图：每 20 分钟 1 个 part，09:00-22:40
0,20,40 9-22 * * * cd /home/ubuntu/xiuren && /home/ubuntu/spider_xhs/venv/bin/python push_to_tg.py 1 >> logs/push.log 2>&1
```

说明：
- `run_search.py` 不带条数参数时，先读 `~/spider_xhs/search_count.conf`（文件里只有一个数字），
  没有这个文件则默认 21；带了参数则以参数为准。关键词轮换由 `keyword_state.json` 自动推进。
- 微博和秀人用的都是 `~/spider_xhs/venv/bin/python`（系统 python3 没有 requests/dotenv，
  且只有这个 venv 装了 torch + transformers）。三个项目共用一个 venv，换服务器时一起装。
- 日志在各项目的 `logs/` 里（search.log、push.log、fetch.log），出问题先看日志，不要直接重跑。
- 搜一次约 5–6 分钟（21 条 × 随机 3–6 秒间隔 + 下载），抓一套约 5–8 分钟，
  不要把两个搜索/抓取任务排得太近。
- 如果某天队列里没图了，push_to_tg.py 会安静退出，不报错，这是正常的。
- 三条线的推图 crontab 时间完全重合（都在 :00/:20/:40），但各推各的队列、互不干扰；
  群里同一分钟最多同时收到 3 条消息（小红书 1 条 + 微博 1 条 + 秀人 1 个 part）。

---

## 6. 定时任务清单（全部）

| 任务 | 频率/时间 | 执行方 | 内容 | 备注 |
|---|---|---|---|---|
| 小红书搜索 | 每天 09:00、15:00 | 服务器 crontab | 各搜 21 条（2026-12-05 临时 11 条） | 关键词轮换，见 xhs-keywords.json |
| 小红书推图 | 每 20 分钟，09:00–22:40 | 服务器 crontab | 每次推 1 条笔记（≤10 张图），每天 42 条 | 队列空了就安静退出 |
| 微博搜索 | 每天 09:00、15:00 | 服务器 crontab | 每次关键词 10 条 + 跟账号 10 条，共 20 条 | 关键词轮换（与小红书同一套 14 词）；跟账号轮换 10 个号 |
| 微博推图 | 每 20 分钟，09:00–22:40 | 服务器 crontab | 每次推 1 条微博（≤10 张图），每天最多 42 条 | 队列空了就安静退出；CLIP 未装好时不要开推送 |
| 秀人套图抓取 | 每天 08:00、20:00 | 服务器 crontab | 每次整套抓 1 套写真（约 100–130 张），按 10 张切 part | 品牌轮换 xiuren/feilin/huayang/imiss/mfstar |
| 秀人推图 | 每 20 分钟，09:00–22:40 | 服务器 crontab | 每次推 1 个 part（≤10 张图），每天约 26–28 个 part | 队列空了就安静退出 |
| 每轮条数恢复 | 2026-12-06 08:50（一次性） | 服务器 crontab | 把 search_count.conf 改回 21 | 之后每天恢复 21+21 |
| 机器人推图 | 连续，每 5 分钟 1 张 | Nodaroo 容器内 bot.py | 精品中国源，CLIP 过滤 | 容器删了就按 4.1 重建 |
| Cloudflare 保活 | 每 5 分钟 | Cloudflare Cron 触发器 | ping 4 个 Vercel 源站 + 迈阿密 | 在 Worker 设置里，不在 crontab |
| make.fun 循环 | 每 4 小时（00:57/04:57/08:57/12:57/16:57/20:57） | 智能体后台 | 按 4.5 的选赛标准找赛、投稿 | **离不开智能体**，换智能体后按 SKILL.md 重建 |
| 互联网羊毛搜集 | 每 6 小时 | 智能体后台 | 搜免费域名/VPS/AI 额度，只推核实过的 | 同上 |
| 赚钱方法 + AI 资讯 | 每 6 小时 | 智能体后台 | 同上 | 同上 |

**下载与推送的平衡（用户 2026-12-04 定）**：每天下载 42 条 = 每天推送 42 条，不留冗余。
稳定后先提到每轮 50 条，再考虑多推。任何时候下载 ≠ 推送时，先查队列再调，不要盲目加量。

---

## 7. 铁律（接手的智能体必须遵守，违反任何一条都可能毁账号）

1. **绝不在腾讯云上海服务器上搭代理节点。** 它只做爬虫和推图的客户端。这是 2026-11-30 定下的铁律。
2. **小红书 Cookie 失效时，报“失效”并停下，等用户扫码。** 不自动重登、不反复要验证码、不烧登录次数。检测靠搜索任务本身，不要另加探活。
3. **不要给小红书加任何额外选项。** 它运行稳定，动它就是添乱（用户 2026-12-04 原话）。
4. **机器人只推真人照片。** 不要动漫、不要插画、不要 AI 图、不要外国女人（2026-12-04 定为精品中国源）。CLIP 硬拒：AI ≥ 0.20、动漫 ≥ 0.20、插画 ≥ 0.20、水印 ≥ 0.40、清晰度 < 250 或最短边 < 500px 不要。
5. **未成年保护是硬线**：机器人和小红书的屏蔽词里，校服、JK、学生、少女、萝莉、未成年、teen、young 等永远不许删。只放开过泛指的“制服”。
6. **不要伪造证明。** Falitata 地址证明、学生验证、年龄验证，假图、假材料一律不传，用户自己处理。
7. **不要运行 `nodaroo-node/test_clip.py`。** 它会访问 huggingface.co 触发分享页审批，用户已明确禁止。清晰度和去重用纯 PIL 就够了。
8. **不要卖节点、不要刷量、不要买量、不要卖非原创内容。** 免费层都是个人使用，不可商用。
9. **make.fun 报名费永远禁。** 不要问，不要交。
10. **手机号、Token、UUID、Keypair 不要写进本仓库、不要发群里、不要留在聊天记录里。**
11. **“测通”的标准是用户那边的网络**，不是智能体自己 VM 的结果。只在自己这边通了不算数。
12. **用户说停就立刻停**，报清做到哪一步，不要追问、不要再推同一件。
13. **秀人套图整套抓、按 part 推，绝不重复。** 一套写真要翻完所有分页一次拿全，
    按 10 张切 part、每 20 分钟推 1 个 part；同一套图绝不抓第二遍、绝不推第二遍，
    去重靠 `set_state.json`（记已抓套图 id）+ 推送时 dHash（记已推图指纹）两层。
    不要手动删状态文件“清一下试试”，删了会重复抓、重复推。

---

## 8. 如何更新本仓库

代码改了之后，要同步更新本仓库，否则备份就过期了：

1. 把改动后的文件拷到本仓库对应的目录（不要带任何配置文件和密钥，提交前用
   `grep -rE "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}" .` 自查，
   有输出就说明有 UUID 漏进来了，先处理掉再提交）。
2. 更新本 README 里对应的说明（版本号、时间、行为变化）。
3. 推送到 GitHub（`github push-files --owner w520d --repo nidie-infra --branch main`）。
4. 在群里或跟用户说一声改了什么。

**本仓库是私有的。** 不要改成公开——里面虽然没密钥，但有完整的架构和配置细节，公开了等于把路子摊给别人看。

---

*最后更新：2026-12-04。维护者：女儿（ww 的智能体）。*
*如果读到这里的你不是女儿，而是接手的另一个智能体：欢迎，先读第 7 节，再按第 4 节动手，有拿不准的就问用户，不要猜。*
