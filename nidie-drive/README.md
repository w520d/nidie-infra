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

- **不用 S3 预签名直传**：没有 R2 API Token，大文件由前端分片（32MB/片、并发 3）PUT 到 Worker，Worker 用 R2 Binding 的 Multipart API 落盘，支持 5GB+。全程同源，无 CORS 配置问题。
- **下载/预览走 Worker 流式转发**，支持 HTTP Range（206），分享过期与下载次数才能真正生效（预签名直链无法撤销、无法计数）。
- **分享计数原子递增**：单条条件 UPDATE，`changes=0` 即拒绝；Range 请求只在起始字节为 0 时计一次，视频播放不烧次数。
- **uploadId 归属绑定**：分片会话在 D1 中绑定 key，part/complete/abort 校验，防止拿到 uploadId 覆盖任意文件。
- **安全头**：预览响应 `Cache-Control: private, no-store` + `Content-Security-Policy: sandbox` + `nosniff`，防同源存储型 XSS 与缓存绕过过期；状态变更请求做同源 Origin 校验防 CSRF。

## Bindings 与 Secrets

| 类型 | 名称 | 说明 |
|---|---|---|
| R2 Bucket | `DRIVE` | 桶 `nidie-drive`，保持私有，**不要**开 r2.dev 或公开自定义域名 |
| D1 Database | `DB` | 库 `nidie-drive`（uuid `aff716b9-1614-4882-b832-31a8f2581af5`），先执行 `migrations/0001_init.sql` |
| Secret | `ADMIN_USERNAME` | 管理员用户名 |
| Secret | `ADMIN_PASSWORD` | 管理员密码（只存 Secret，代码恒定时间比较） |
| Secret | `JWT_SECRET` | JWT HS256 签名密钥（随机长字符串） |
| Secret | `WEBDAV_USER` / `WEBDAV_PASSWORD` | WebDAV 独立账号密码（与网页登录分开）；设置页重置后以 D1 meta 中的 PBKDF2 哈希为准 |
| Var | `TURNSTILE_ENABLED` | `false`（默认关）；开启时还需 `TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET` |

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

- **大文件经 Worker 中转**：上传分片与下载都消耗 Worker 请求数与带宽（免费额度内个人使用足够）；单请求体上限由分片（32MB）规避。后续如拿到 R2 S3 API Token，可升级为预签名直传/直下（需配桶 CORS 并 expose `ETag`），但分享下载若改直链将失去次数控制，建议只对管理端传输启用。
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
