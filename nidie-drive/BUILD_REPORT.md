# BUILD_REPORT — Nidie Drive

构建日期：2026-12-07。未部署到线上，未改动 Cloudflare 账号资源（R2 桶 `nidie-drive`、D1 库 `nidie-drive` 由主智能体预先建好，本项目只引用 binding 名 `DRIVE`/`DB`）。

## 交付物

- `dist/worker.js`：**349.6 KiB**（358,033 字节），单文件 ES module，前端 HTML/JS/CSS 全部内嵌，远低于 2MB 预算。
- 前端单文件 `dist-app/index.html`：303,904 字节（gzip 约 91.5KB）。
- `npm run build` 成功；`tsc --noEmit` 全项目 0 错误。

## 目录结构

```
nidie-drive/
├── index.html                  # Vite 入口
├── package.json / tsconfig.json / vite.config.ts / wrangler.jsonc
├── migrations/0001_init.sql    # shares / login_attempts / meta
├── scripts/
│   ├── build-worker.mjs        # esbuild 打包 worker（.html text loader）
│   └── smoke.mjs               # Miniflare 本地冒烟
├── src/
│   ├── types.d.ts
│   ├── worker/                 # 后端 Hono + TS
│   │   ├── index.ts            # 全部路由
│   │   ├── crypto.ts           # JWT HS256 / PBKDF2 / 短链 id
│   │   ├── util.ts             # 路径校验 / Range / 列目录 / 统计
│   │   └── env.ts
│   └── app/                    # 前端 React 19 + TS
│       ├── main.tsx / App.tsx / Guest.tsx / Modals.tsx
│       ├── api.ts / components.tsx / utils.ts / theme.ts
│       └── styles.css          # 手写 CSS，深浅色，移动端适配
├── dist/worker.js              # 最终交付物
├── README.md
└── BUILD_REPORT.md
```

## 冒烟测试结果（Miniflare 本地 R2 + D1，`npm run smoke`）

26 项全部通过：

| # | 用例 | 结果 |
|---|---|---|
| 1 | GET / 返回 SPA | PASS |
| 2 | GET /api/me 未登录 → 401 | PASS |
| 3 | 登录密码错误 → 401 | PASS |
| 4 | 登录成功 + 下发 Cookie | PASS |
| 5 | GET /api/me 返回管理员 | PASS |
| 6 | 建文件夹 docs/ | PASS |
| 7 | 小文件上传 | PASS |
| 8 | 列表含 hello.txt | PASS |
| 9 | 根目录列表含 docs 文件夹 | PASS |
| 10 | 预览 Range bytes=0-4 → 206 内容正确 | PASS |
| 11 | 分片 create | PASS |
| 12–13 | 分片 part 1（5MiB）/ part 2（尾片） | PASS |
| 14 | 分片 complete | PASS |
| 15 | 分片文件尾部 Range 读取正确 | PASS |
| 16 | 创建密码分享（7 天/限 2 次） | PASS |
| 17 | 访客 info：hasPassword + valid | PASS |
| 18 | 未验证密码下载 → 401 | PASS |
| 19 | 密码错误验证 → 401 | PASS |
| 20 | 密码正确验证 + Cookie | PASS |
| 21 | 访客下载内容一致 | PASS |
| 22 | 统计 fileCount/usedBytes 正确 | PASS |
| 23 | 撤销分享 | PASS |
| 24 | 撤销后 info valid=false | PASS |
| 25 | 批量删除 | PASS |
| 26 | 校准后统计归零 | PASS |

后端子任务另跑了 48 项扩展冒烟（防爆破 429、中文名上传/覆盖统计、Range 416、`filename*=UTF-8''`、重命名冲突 409、路径穿越 400、maxDownloads=1 的 Range 计数语义、文件夹分享列目录/下载/穿越拦截等），全部通过。

## 开源调研与借鉴（许可证）

调研了现成 Cloudflare Workers + R2 网盘/文件管理器项目，结论：没有与本架构（单文件 Worker 内嵌前端 + R2 Binding Multipart + D1 分享表）完全同构的成熟项目可整仓复用，故**代码全部自写**，借鉴以下项目的成熟做法并避开其已知坑：

| 项目 | 许可证 | 借鉴/对照点 |
|---|---|---|
| G4brym/R2-Explorer | MIT | 分享链接 API 形状与状态码语义、delimiter 列目录、Range 预览、中间件默认拒绝结构。避开其坑：分享元数据存 R2 JSON 计数不原子、密码进 URL 查询参数、裸 SHA-256、btoa 中文文件名报错——本项目分别用 D1 原子计数、POST 验证换 cookie、PBKDF2、query 传 key |
| vikiboss/r2-web | MIT | 前端上传队列/分片并发/冲突处理交互思路。不采用其浏览器持 S3 凭证架构 |
| abersheeran/r2-webdav | Apache-2.0 | 协议细节参考（未引入代码；将来加 WebDAV 挂载时的首选参考实现） |
| neverinfamous/R2-Manager-Worker | MIT | 鉴权加固清单：同源 Origin 校验、防 CSRF、所有 hostname 都要走同一套鉴权 |
| hhy-2021/EdgeStash | MIT | 单文件 worker.js 内嵌页面 + API 的组织形态对照 |
| longern/FlareDrive | MIT | 大文件分块绕开单请求限制的判断；反面教材：公开桶直链绕过鉴权——本项目桶保持私有 |
| ling-drag0n/CloudPaste | 许可证不一致（声称 Apache-2.0，GitHub 识别为 Other） | 只借 D1 分享/清理思路，未抄代码 |
| DullJZ/bashupload-r2 | GPL-3.0 与无许可证说法冲突 | 只借过期清理思路，未抄代码 |

调研驱动的安全加固（已落地）：分享 id 12 位随机串；预览 `Cache-Control: private, no-store` + `CSP: sandbox` + `nosniff`；状态变更请求同源 Origin 校验；uploadId 与 key 在 D1 绑定校验；分享计数只认 Range 起始请求；桶不公开、无 CORS。

## 遗留问题

- Turnstile 开启路径只做了代码实现，未对真实 siteverify 联调（默认关）。
- 文件夹重命名/移动逐个 copy+delete，超大文件夹慢且无事务（R2 固有限制）。
- 大文件经 Worker 中转（无 R2 S3 Token 的架构取舍），升级路径见 README。
- 文本预览整文件 fetch 后截断 1MB 展示，超大文本会先下载全文。
- 部署、域名绑定、Secrets 注入由主智能体经 Cloudflare API 完成；首次上线后建议点一次统计校准。


## v2 增量（2026-12-07）：WebDAV + 回收站

- 新增 `src/worker/webdav.ts`（/dav/，Basic Auth 独立账号，PROPFIND/GET/HEAD/PUT/DELETE/MKCOL/MOVE/OPTIONS）、`src/worker/trash.ts`（.trash/ 前缀 + D1 trash 表，30 天保留，访问时顺带清理）、`migrations/0002_trash.sql`；前端新增回收站抽屉与设置弹窗（WebDAV 地址/账号/重置密码）。
- 删除语义变更：网页与 WebDAV 删除均移入回收站；usedBytes 含回收站占用并单独返回 trashBytes/trashCount，fileCount 只计活文件；进回收站自动撤销相关分享。
- WebDAV 密码重置不改 Secret（Worker 无权自改）：新密码 PBKDF2 哈希存 D1 meta `webdav_password_hash`，鉴权优先于 Secret，明文只回显一次。
- 本地冒烟扩至 49 项全过；生产实测：回归（登录/上传/列表/分享/访客下载/撤销/统计）、回收站（删除/列表/恢复/文件夹整删/彻底删除/统计变化）、WebDAV curl（401/OPTIONS/MKCOL/PUT 中文名/PROPFIND XML/GET 内容一致/Range 206/HEAD/MOVE/DELETE/.trash 拒绝）全部通过，测试数据清理后统计归零。
- 部署：D1 执行 0002 migration；新增 WEBDAV_USER/WEBDAV_PASSWORD 两个 Secret；脚本 gzip 后 base64 分两块经临时 KV 中转拼装上传（keep_bindings 保住原有 secret_text），临时 KV 已删除。dist/worker.js 约 370KiB。
