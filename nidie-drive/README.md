# Nidie Drive — Cloudflare Workers 个人私有云盘

单文件 Worker 内嵌 React 前端，R2 存文件，D1 存分享/限流/统计。零额外服务器成本，适配 R2 免费额度（10GB）。

## 架构

```
浏览器 ──同源──▶ Cloudflare Worker (dist/worker.js, Hono)
                   ├─ /              管理端 SPA（React 19，构建后内嵌）
                   ├─ /s/:id         访客分享页（同一 SPA 按路由渲染）
                   ├─ /api/*         管理 API（JWT Cookie 鉴权）
                   ├─ /dav/*         WebDAV（独立账号 Basic Auth）
                   ├─ /s/:id/*       公开分享接口（密码/过期/次数校验）
                   ├─ R2 Binding DRIVE ── 文件对象（虚拟目录 = key 前缀）
                   └─ D1 Binding DB ───── shares / login_attempts / meta
```

关键设计（与常见 S3 预签名方案的差异）：

- **上传双路径**：默认大文件由前端分片（8/16MB/片、并发 6）PUT 到 Worker 中转落盘（支持 5GB+，全程同源无 CORS）；配好 R2 API Token 三个 secret 后管理端自动切换预签名直传（浏览器直达 R2 S3 接口，Worker 只签名），直传失败自动回退中转不丢文件。详见 `docs/direct-upload.md`。
- **下载/预览走 Worker 流式转发**，支持 HTTP Range（206），分享过期与下载次数才能真正生效（预签名直链无法撤销、无法计数）。
- **分享计数原子递增**：单条条件 UPDATE，`changes=0` 即拒绝；Range 请求只在起始字节为 0 时计一次，视频播放不烧次数。
- **uploadId 归属绑定**：分片会话在 D1 中绑定 key，part/complete/abort 校验，防止拿到 uploadId 覆盖任意文件。
- **安全头**：预览响应 `Cache-Control: private, no-store` + `Content-Security-Policy: sandbox` + `nosniff`，防同源存储型 XSS 与缓存绕过过期；状态变更请求做同源 Origin 校验防 CSRF。

## Bindings 与 Secrets

| 类型 | 名称 | 说明 |
|---|---|---|
| R2 Bucket | `DRIVE` | 桶 `nidie-drive`，保持私有，**不要**开 r2.dev 或公开自定义域名 |
| D1 Database | `DB` | 库 `nidie-drive`（uuid `(version id redacted)`），先执行 `migrations/0001_init.sql` |
| Secret | `ADMIN_USERNAME` | 管理员用户名 |
| Secret | `ADMIN_PASSWORD` | 管理员密码（只存 Secret，代码恒定时间比较） |
| Secret | `JWT_SECRET` | JWT HS256 签名密钥（随机长字符串） |
| Secret | `WEBDAV_USER` / `WEBDAV_PASSWORD` | WebDAV 独立账号密码（与网页登录分开）；设置页重置后以 D1 meta 中的 PBKDF2 哈希为准 |
| Var | `TURNSTILE_ENABLED` | `false`（默认关）；开启时还需 `TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET` |
| Secret（可选） | `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ACCOUNT_ID` | 预签名直传用；三者齐全才启用，缺失时自动回退 Worker 中转。建 token 与配桶 CORS 见 `docs/direct-upload.md` |

## 构建

```bash
npm install
npm run build        # vite build 前端单文件 + esbuild 打包 dist/worker.js
npm run typecheck    # tsc --noEmit
npm run smoke        # Miniflare 本地冒烟（本地 R2+D1，无需登录）
```

产物 `dist/worker.js` 为单文件 ES module（`export default { fetch }`），约 350KB。

## 部署（Cloudflare API）

本项目由主智能体通过 Cloudflare API 部署，要点：

1. 创建 R2 桶 `nidie-drive`（已就绪）、D1 库 `nidie-drive`（已就绪），对 D1 执行 `migrations/0001_init.sql`。
2. 上传 Worker 脚本 `dist/worker.js`，绑定 R2 `DRIVE`、D1 `DB`，以 `secret_text` 注入三个 Secrets，`TURNSTILE_ENABLED=false`。
3. 绑定自定义域名（国内直连必需，`*.workers.dev` 大概率无法直连）：在账号已有 zone 下加一条路由/自定义域指向该 Worker，如 `drive.<你的域名>`。注意：若同时保留 workers.dev 地址，它走同一套登录鉴权，不构成后门；如需更严格可在控制台关闭 workers.dev 与 preview URL。
4. 首次登录后到顶部统计点一次「校准」，让 D1 计数器与桶内实际用量对齐。

本地调试：`npm run dev`（wrangler dev --local，本地模拟 R2/D1，需自备 `.dev.vars` 写三个 Secret 的本地值，不要提交）。

## 功能清单

- 单用户登录（防爆破：同 IP 10 分钟失败 ≥5 次 429；Turnstile 可选开关）
- 虚拟目录浏览、面包屑、新建文件夹、重命名、移动、批量删除、搜索、列表/网格切换、排序
- 拖拽/多文件上传队列（进度、速度、取消、重试）；小文件直传，大文件分片
- 在线预览：图片、PDF、文本、Markdown、代码、音频、视频（Range 流式）
- 分享链接 `/s/:id`：可选密码、有效期 1/7/30 天/永久、最大下载次数、文件夹分享、随时撤销；访客免登录
- 存储统计：已用空间/文件总数，超过 8.5GB 警告；一键校准
- 回收站：删除（网页与 WebDAV）先移入 `.trash/` 前缀并记 D1，30 天后自动彻底删除（访问回收站/统计时顺带清理，无 cron）；可恢复（冲突自动改名）、彻底删除、清空；占用空间计入已用并单独标注；文件进回收站时其分享链接自动撤销，恢复后不自动恢复分享
- WebDAV：`/dav/` 标准接口（OPTIONS/PROPFIND/GET/HEAD/PUT/DELETE/MKCOL/MOVE，Depth 0/1，Range 下载，中文名），可挂载到 NAS 文件管理器、RaiDrive、rclone、Infuse；独立账号密码、失败限流与登录一致；设置页可查看地址/账号并重置密码（新密码只显示一次）
- PWA：manifest + service worker，可安装到桌面/主屏；深浅色自动切换，移动端适配

## 已知限制与升级路径

- **下载与分享仍经 Worker**（次数/过期控制需要）；管理端上传已实现预签名直传（本地完成、待批准部署），快传小文件、收集箱、WebDAV 仍走中转。
- 文件夹重命名/移动为逐个 copy+delete，超大文件夹较慢且无事务（R2 本身不支持）。
- 搜索为全桶扫描匹配（上限 10 万对象/500 条结果），个人量级无压力。
- 分享 id 为 12 位随机串；链接本身即凭证，勿公开传播带密码分享的密码。
- WebDAV 单文件 PUT 上限 100MB：Cloudflare 免费计划在边缘拒绝更大的请求体（Worker 内已对大/未知长度 body 走 R2 multipart 流式写入，但绕不过平台上限）；大文件请用网页分片上传。WebDAV 为 DAV class 1，不支持 LOCK/UNLOCK/PROPPATCH（部分 Office 直编场景受限，挂载读写不受影响）。
- 根目录下不能创建名为 `.trash` 的文件夹（回收站保留名，文件 API 与 WebDAV 均不可见、不可访问）。

## 参考与许可证

实现思路借鉴了以下开源项目（代码为自写，未整仓复制；详见 BUILD_REPORT.md）：

- G4brym/R2-Explorer（MIT）— 分享链接 API 形状、delimiter 列目录、Range 预览思路
- vikiboss/r2-web（MIT）— 上传队列/分片交互思路
- abersheeran/r2-webdav（Apache-2.0）— 协议细节参考（未引入代码）
- neverinfamous/R2-Manager-Worker（MIT）— 鉴权加固清单（同源校验、hostname 覆盖）
- hhy-2021/EdgeStash（MIT）— 单文件 Worker 组织形态对照

## V2 Milestone 1（2026-12-10 已部署，Worker v6）
- 后端拆分：`src/worker/routes/{auth,files,upload,share}.ts` + `context.ts`，index.ts 只做中间件/挂载/静态回退。
- 前端迁移 Workers Static Assets（ASSETS binding，run_worker_first=/api/*,/s/*,/dav/*,manifest,sw.js），Worker 包 350KB→62KB；部署走 Cloudflare API assets-upload-session + 脚本 PUT（keep_bindings secret_text），域名/R2/D1 绑定不变。
- 分片 16MB（<100MB 文件 8MB），分片与小文件上传零拷贝流式（无 Content-Length 时 16MB 有界缓冲回退）；服务端拒绝 >16MB 单片。
- Range 0-1 探测不扣下载次数 + 同 share+IP 30 秒防抖（share_hit_dedup，expires_at 为 epoch 毫秒）；迁移 `0003_upgrade_v2.sql` 已执行（api_tokens/quick_items/inboxes 一并建好备用，M2-M4 未实现）。
- 危险扩展名（html/svg/xml/js 等）预览强制 attachment + nosniff + CSP sandbox。
- R2 Lifecycle：quick/ 7天、relay/ 7天、inbox/ 3天、.trash/ 30天、未完成分片 1天 Abort（已 API 配置并回读验证）。
- 现有文件仍在桶根目录，未迁移；drive/ 前缀规划未启用。
- 回滚点：Worker v5 `(version id redacted)`（versions 部署 API 回滚）；源码备份 `backup-m1/src-before/`。

## V2 Milestone 2（2026-12-10 已部署，Worker v7）
- PAT：`api_tokens` 管理 API（创建明文只显示一次、存 SHA-256、scopes quick:write/nas:sync/admin:read、吊销），设置页管理区；PAT 仅可调快传与 quick/ 前缀分片，不能管理令牌/文件。
- 快传：`POST /api/quick/upload`（JSON 文本 / multipart 表单 ≤50MB / raw 流式 ≤100MB）、`POST /api/quick/register`、分片 complete `createQuickShare`；quick/ 前缀、默认 48h、短链 `/s/:id` + 6 位取件码，返回 url/pickup_code/expires_at（epoch 秒）。
- 取件：`GET /s/code/:code`（浏览器取件页 / API 302）、`GET /api/pickup/:code`（同 IP 10 次失败/10 分钟限流）；登录页与工具栏取件码输入框。
- 阅后即焚：max_downloads=1 快传严格计数（不走 30 秒防抖），文本焚后清空 D1 内容。
- 前端：Ctrl+V 粘贴文件/截图/文本快传、快传弹窗（有效期/阅后即焚）、二维码+短链+取件码三合一弹窗（qrcode 前端渲染）、Android PWA share_target + SW 拦截暂存 IndexedDB。
- 交付脚本：`scripts/win-quickshare.py`（右键菜单 --install、直传/分片、剪贴板+终端二维码）、`scripts/ios-shortcuts.md`。
- 测试：typecheck 通过；Miniflare 冒烟 91/91（M1 回归 63 + M2 新增 28）。
- 部署状态：2026-12-10 与 M3/M4 一起部署为 Worker v7 `(version id redacted)`，回滚点 M1 v6 `(version id redacted)`；0004 迁移已执行；线上验证首页/资产/登录/文件/统计/PAT 列表/收集箱列表/快传取件/ZIP 空包均正常。源码备份 `backup-m2/`。

## V2 Milestone 3（2026-12-10 已部署，Worker v7）
- 浏览器端缩略图：上传图片后前端 Canvas 长边缩到 400px、质量 0.75 导出 webp（旧 Safari 回退 jpeg），POST `/api/thumbnail?key=`（仅管理员会话、只收 webp/jpeg ≤512KB、原文件须存在），服务端算确定性 key `.thumbs/<sha256(原key)>.webp` 落盘，客户端不能自选目标；快传小文件同样生成。管理端网格与访客文件夹页优先渲染缩略图（访客走 `/s/:id/thumb?path=`，每次复查分享密码/过期/撤销，不扣下载次数），缺失时回退原图（管理端）/图标（访客端，避免烧次数）。`.thumbs/` 在文件 API、搜索、WebDAV、ZIP 中全部不可见且不可直接写；重命名/移动缩略图跟随，进回收站即删除（恢复后回退图标，重新上传即再生——懒清理，不做服务端转码）。缩略图字节计入已用空间、不计文件数。
- 文件夹一键打包：`GET /s/:id/zip`（可带 `?prefix=` 子目录）与管理端 `GET /api/zip?prefix=`，ZIP STORE 无压缩 + Data Descriptor 流式输出（`src/worker/zip.ts`，增量 CRC32、pull 背压、内存恒定）。严格复用分享校验：密码错误/过期/撤销不扣次，整包只扣 1 次（同 IP 30 秒防抖与单文件下载一致，快传文件夹严格计数）；先收集并校验上限再扣次。上限（2026-12-11 Sprint1 P0）：访客与管理员均 ≤40 文件/200MB（免费版单请求 50 子请求硬上限），单文件 <4GB（ZIP32），超限 413 明确报错不扣次；ZIP 响应带 CSP sandbox + nosniff。条目名净化防 zip-slip（`../`、绝对路径、盘符一律跳过）、中文名 UTF-8 flag、空文件夹保留目录条目、空包为合法空 ZIP。访客页与管理端工具栏均有打包下载按钮。
- 测试：typecheck 通过；冒烟新增 M3 32 项（缩略图权限/跟随/清理、ZIP 结构+CRC+中文名+计数+zip-slip+过期不扣次），ZIP 另经 Python zipfile 与 unzip 独立验证。

## V2 Milestone 4（2026-12-10 已部署，Worker v7）
- 反向收集箱：管理 API `POST/GET /api/inboxes`、`POST /api/inboxes/:slug/disable|enable`、`DELETE /api/inboxes/:slug`（仅管理员会话；设置页可建箱、复制链接、停用/启用/删除）。公开页 `/drop/:slug` 免登只写：`GET /drop/:slug/info`、`POST /drop/:slug/verify`（可选密码，10 次失败/10 分钟限流）、`POST /drop/:slug/upload`（raw ≤100MB / 表单 ≤50MB）、16MB 分片 `multipart/create|part|complete|abort`（每片可重试续传）。文件由服务端生成 key 落 `inbox/<slug>/<随机段>/<净化文件名>`，严禁列举（`/list` 恒 404），访客看不到任何已上传文件。单文件上限 + 总量上限：总量按生命周期原子记账（迁移 `0004_inbox_limits.sql` 新增 `max_total_size/uploaded_bytes/uploaded_count`，上传前条件 UPDATE 预留、失败/abort 退还、complete 按实际大小对账；NAS 抽干不退还额度）。公开上传限流 100 次/IP+slug/10 分钟。
- Webhook：收集箱可配 `notify_webhook`，上传完成后异步 POST JSON（event/slug/title/filename/size/uploaded_at），失败不影响上传。防 SSRF：只允许 https、443 端口、无 URL 账号密码，拒绝 localhost/.local/.internal、内网/保留/元数据 IP 字面量与非全局 IPv6。限制：Worker 内无法做 DNS 解析钉扎，域名重绑定到内网 IP 的极端情况靠 Cloudflare 出站策略兜底，webhook 请只填可信服务（Telegram/Bark/Gotify 等）。
- NAS 正向分发：`POST /api/nas/register-share`（PAT scope `nas:sync` 或管理员会话），校验 `relay/` 前缀且对象在 R2 真实存在（文件或文件夹）后建快传分享，返回直链 + 6 位取件码 + 过期（ttl_hours 默认 48、上限 168，与 relay/ 7 天生命周期对齐）；scope 不对 403、越界前缀 400、不存在 404。文件夹分享可直接用 M3 的 ZIP 打包。
- 灾备元数据：`GET /api/admin/backup-meta`（PAT scope `admin:read` 或管理员会话）导出 shares/quick_items/inboxes/api_tokens 元数据 JSON（时间戳 epoch 毫秒）。安全取舍：绝不导出密码哈希、取件码、文本内容、PAT 哈希、webhook URL（常内嵌 token），只给 has_password/has_webhook 等布尔位；灾后恢复 = 按元数据重建分享/收集箱/PAT（旧链接 id 可保留、密码需重设）。
- NAS 脚本：`scripts/nas/`（inbox 抽干 rclone move --min-age 2m、outbox 正向推送+register-share、单文件 relay-share、每日冷备 + backup-meta 拉取、common.sh + nas.env.example 占位配置、README 精确到 rclone S3 remote 建法/cron/PAT 创建位置）。现有文件在桶根、drive/ 前缀未启用：每日冷备默认 sync 桶根并排除 quick/relay/inbox/.trash/.thumbs，将来启用 drive/ 只改 `DRIVE_PREFIX=drive`。脚本全占位符、无真实密钥，bash -n 全过。
- 部署注意：M3/M4 与 M2 一起部署时，除 assets-upload-session + 脚本 PUT 外，须先对 D1 执行 `migrations/0004_inbox_limits.sql`（0003 已在线上执行）；wrangler.jsonc 的 run_worker_first 已加 `/drop/*`。回滚点仍为线上 M1 Worker v6；0004 只是给 inboxes 加列，回滚旧 Worker 不受影响。
- 测试：冒烟 M3+M4 新增 78 项，总计 169/169 全绿（含 M1/M2 回归 91 项）；typecheck 通过；build 成功（dist/worker.js 约 100KB，dist-app JS 约 347KB / gzip 107KB）。

## 直传提速（2026-12-10 本地实现，未部署）
- 背景：用户报告国内外上传都只有 300 多 KB/s。管理端上传新增 R2 预签名直传：Worker 用 WebCrypto 做 AWS SigV4（零新依赖，`src/worker/direct.ts`），小文件单 PUT 预签名（content-type 入签、finalize 结算统计且幂等），大文件 S3 multipart（create/complete/abort 由 Worker 服务端签名调用，分片每片现签现用 1 小时有效）；uploadId 仍绑 D1 校验 key，complete 处理 S3 的 HTTP 200+`<Error>` 怪癖。仅管理员会话可签（PAT/收集箱访客拒绝）。
- 回退：三个 R2 secret 缺任一时接口返回 `{enabled:false}` 前端静默中转，部署代码本身不改变线上行为；直传中途失败（CORS/ETag/网络）自动中止并整文件回退中转。分片并发 3→6（localStorage `nidie-upload-concurrency` 可调 1–8，中转与直传共用同一引擎、每片重试 3 次、进度保持）。
- 测试：typecheck 通过；build 成功（dist/worker.js 约 109KB）；冒烟 204/204（原 169 + 直传 35：无 secret 回退、假凭证 mock S3 独立验签、篡改签名头 403、中文 key、统计幂等、绑定校验、PAT 拒绝）。
- 部署还差（需用户批准，精确步骤见 `docs/direct-upload.md`）：部署代码（批准卡）→ 建单桶 Object Read & Write 的 R2 API Token → 桶 CORS 只允许 `https://pan.nidie.ggff.net` 的 PUT/POST 并暴露 ETag → 三个凭证设 Worker secrets → 线上同文件测速验证。回滚点：`backup-pre-direct/`（源码+dist，不含密钥/node_modules）；停用直传只需删三个 secret。

## P0 APAC 桶迁移（2026-12-10）
- 新桶 `nidie-drive-apac`（location APAC），CORS 单域名+ETag、5 条 Lifecycle 已配并回读验证。
- 旧 ENAM 桶 3 对象全量 copy，etag/字节一致；旧桶保留未删，稳定 24h 后再删。
- Worker DRIVE 绑定已切新桶，R2_BUCKET_NAME=nidie-drive-apac；ZIP 上限 40 文件/200MB（访客/管理员一致）、缩略图缓存 Key 含 etag。
- 直传 Token 需用户控制台创建（Object Read & Write 只选 nidie-drive-apac），设 R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_ACCOUNT_ID 三个 secret 后自动启用。

## 夜班迭代（2026-12-10 深夜，待部署审批）
- WebDAV CORS：预检免鉴权放行 Obsidian Origin（app://obsidian.md、capacitor://localhost、http://localhost[:port]），实际请求回 ACAO 并暴露 ETag/DAV/Allow 等；外国 Origin 无授权。修复前现网预检 401 无 ACAO（Obsidian 连不上根因）。
- 分享/缩略图边缘缓存加 X-Cache HIT/MISS 观测头（命中时才标 HIT，缓存体内不烘焙）。
- 冒烟 217/217（新增 DAV CORS 6 项）；部署审批超时未上线，回滚点 v11 `(version id redacted)`，源码备份 `backup-pre-obsidian-cors-src/`。资产已上传会话完成，明早批准后重走部署流程即可。
- 现网实测（部署前版本）：首屏 TTFB 0.44–0.58s（VM 侧）、资产 CF-Cache HIT+immutable、h3 已开；中文 ZIP 条目/UTF-8 标志/CRC 正常；同名覆盖后分享即得新版；取件码+阅后即焚（二次 410）正常；测试数据已清理。
- 一键激活直传：`scripts/activate-direct.sh` / `.ps1`（wrangler secret put 三凭证，不落盘）；明早操作卡 `~/workspace/your_files/网盘明早操作卡.md`。
