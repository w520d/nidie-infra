// Nidie Drive backend — Cloudflare Worker (Hono + R2 + D1).
// Frontend is served by Workers Static Assets (ASSETS binding); this Worker
// only handles /api/*, /s/*, /dav/*, manifest and service worker routes
// (run_worker_first), everything else falls through to static assets.

import { Hono } from 'hono';
import type { AppEnv } from './env';
import { HttpError, errorJson } from './util';
import { registerAuth, requireAdmin } from './routes/auth';
import { registerFiles } from './routes/files';
import { registerUpload } from './routes/upload';
import { registerShares } from './routes/share';
import { registerQuick } from './routes/quick';
import { registerTokens } from './routes/tokens';
import { registerMedia } from './routes/media';
import { registerInboxes } from './routes/inbox';
import { registerNas } from './routes/nas';
import { handleWebDav } from './webdav';

const app = new Hono<AppEnv>();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  c.header('X-Frame-Options', 'SAMEORIGIN');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  c.header('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  const p = new URL(c.req.url).pathname;
  // SPA shell routes (share / pickup / drop pages) are HTML too: they must
  // get inline + CSP, never be treated as a downloadable data packet.
  if (
    p === '/' || p.endsWith('.html') ||
    /^\/s\/[^/]+\/?$/.test(p) || /^\/s\/code\/\d{6}\/?$/.test(p) ||
    /^\/drop\/[^/]+\/?$/.test(p)
  ) {
    c.header('Content-Disposition', 'inline');
    // Tightened 2026-12-11 security seal: no blanket https: sources.
    // Only Turnstile (script/frame/connect) and R2 presigned direct
    // upload/download (connect) leave this origin; previews/thumbs are
    // same-origin, blob: covers local file previews/downloads.
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https://challenges.cloudflare.com https://*.r2.cloudflarestorage.com; font-src 'self' data:; worker-src 'self'; manifest-src 'self'; frame-src https://challenges.cloudflare.com; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'");
  } else if (
    p.startsWith('/api/') || p.startsWith('/dav') ||
    /^\/s\/[^/]+\/.+/.test(p) || /^\/drop\/[^/]+\/.+/.test(p)
  ) {
    // API / file / share / WebDAV payloads are never documents on this
    // origin: sandbox neutralizes stored-XSS if a browser is tricked
    // into rendering one (serveObject already sets this; this seals
    // JSON errors, ZIP, thumbnails and DAV XML too). /sw.js and hashed
    // assets are excluded: a sandbox CSP on the SW script would be
    // adopted as the worker's own policy and break it.
    c.header('Content-Security-Policy', 'sandbox');
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'private, no-store');
  }
});

// CSRF guard: cookie-authenticated state-changing requests must be same-origin.
app.use('*', async (c, next) => {
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  if (
    method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' &&
    path !== '/dav' && !path.startsWith('/dav/') && path !== '/share-target'
  ) {
    const origin = c.req.header('origin');
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { /* malformed */ }
      if (originHost !== new URL(c.req.url).host) {
        return errorJson(403, '跨站请求已被拒绝');
      }
    }
  }
  await next();
});

app.onError((err, c) => {
  if (err instanceof HttpError) {
    // A browser navigating to a share download that fails (expired /
    // password / count exhausted) must see a readable page, not download
    // a 0.x KB JSON "data packet" named after the endpoint.
    const p = new URL(c.req.url).pathname;
    const accept = c.req.header('accept') ?? '';
    if (/^\/s\/[^/]+\/(download|file|zip)$/.test(p) && accept.includes('text/html')) {
      const msg = err.message.replace(/[<>&"]/g, (ch) =>
        ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch] as string);
      const sharePath = p.replace(/\/(download|file|zip)$/, '');
      return new Response(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>下载不可用</title></head><body style="font-family:sans-serif;padding:2rem">` +
        `<h1>下载不可用</h1><p>${msg}</p><p><a href="${sharePath}">返回分享页</a></p></body></html>`,
        {
          status: err.status,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': 'inline',
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          },
        },
      );
    }
    return errorJson(err.status, err.message);
  }
  console.error('unhandled error', err);
  return errorJson(500, '服务器内部错误');
});

app.notFound(() => errorJson(404, '未找到'));

app.get('/manifest.webmanifest', () =>
  Response.json(
    {
      name: 'Nidie Drive',
      short_name: 'Nidie Drive',
      description: '个人云盘',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      share_target: {
        action: '/share-target',
        method: 'POST',
        enctype: 'multipart/form-data',
        params: {
          title: 'title',
          text: 'text',
          url: 'url',
          files: [{ name: 'files', accept: ['*/*'] }],
        },
      },
      background_color: '#0f172a',
      theme_color: '#0f172a',
      icons: [
        {
          src:
            'data:image/svg+xml,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
                '<rect width="100" height="100" rx="20" fill="#2563eb"/>' +
                '<text x="50" y="68" font-size="52" text-anchor="middle" fill="white" ' +
                'font-family="sans-serif" font-weight="bold">N</text></svg>',
            ),
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any',
        },
      ],
    },
    { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' } },
  ),
);

const SERVICE_WORKER = `
const CACHE = 'nidie-drive-v16';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add('/')).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Android PWA share target: stash shared files/text in IndexedDB, then
  // bounce to the app which uploads them as a quick share.
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith((async () => {
      try {
        const form = await event.request.formData();
        const files = form.getAll('files').filter((f) => f && typeof f !== 'string' && f.size > 0);
        const text = [form.get('title'), form.get('text'), form.get('url')]
          .filter((v) => typeof v === 'string' && v).join('\\n');
        await new Promise((resolve, reject) => {
          const open = indexedDB.open('nidie-share', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('pending');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction('pending', 'readwrite');
            tx.objectStore('pending').put({ files, text, ts: Date.now() }, 'share');
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
        });
      } catch (e) { /* fall through to app */ }
      return Response.redirect('/?from_share=1', 303);
    })());
    return;
  }
  if (event.request.method !== 'GET') return;
  // API and share endpoints are always network-only (never cached).
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/dav/') || /^\\/s\\/[^/]+\\/.+/.test(url.pathname) || /^\\/drop\\/[^/]+\\/.+/.test(url.pathname)) return;
  if (event.request.mode === 'navigate') {
    // Network-first (v4): a poisoned cache-first shell (octet-stream, 2026-12-11)
    // made the browser download '/' forever. Only cache/serve text/html shells.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(event.request);
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('text/html')) cache.put('/', res.clone());
        return res;
      } catch (e) {
        const cached = await cache.match('/');
        if (cached && (cached.headers.get('content-type') || '').includes('text/html')) return cached;
        throw e;
      }
    })());
    return;
  }
  // Hashed /assets/* are immutable: cache-first. Others stale-while-revalidate.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(event.request);
    const network = fetch(event.request).then((res) => {
      const ct = res.headers.get('content-type') || '';
      if (res.ok && !ct.includes('octet-stream')) cache.put(event.request, res.clone());
      return res;
    }).catch(() => cached);
    return cached || network;
  })());
});
`.trim();

app.get(
  '/sw.js',
  () =>
    new Response(SERVICE_WORKER, {
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Service-Worker-Allowed': '/',
      },
    }),
);

registerAuth(app);
app.use('/api/*', requireAdmin);
app.get('/api/me', (c) => c.json({ username: c.get('username') }));
registerFiles(app);
registerUpload(app);
registerShares(app);
registerQuick(app);
registerTokens(app);
registerMedia(app);
registerInboxes(app);
registerNas(app);

// Fallback when the service worker is not installed yet: shared files cannot
// be recovered server-side, just land the user in the app.
app.post('/share-target', (c) => c.redirect('/?from_share=1', 303));

app.all('/dav', (c) => handleWebDav(c.env, c.req.raw));
app.all('/dav/*', (c) => handleWebDav(c.env, c.req.raw));

// SPA / static fallback via Workers Static Assets.
app.get('*', async (c) => {
  const url = new URL(c.req.url);
  const path = url.pathname;
  if (
    path.startsWith('/api/') || path.startsWith('/dav/') ||
    (/^\/s\/[^/]+\/.+/.test(path) && !/^\/s\/code\/\d{6}\/?$/.test(path)) ||
    /^\/drop\/[^/]+\/.+/.test(path)
  ) {
    return errorJson(404, '未找到');
  }
  if (!c.env.ASSETS) return errorJson(503, '静态资源未配置');
  const assetRes = await c.env.ASSETS.fetch(c.req.raw);
  const withCache = (res: Response, p: string) => {
    const headers = new Headers(res.headers);
    // Assets uploaded via API may lack MIME (octet-stream -> browser download).
    const mime: Record<string, string> = {
      '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml',
      '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
      '.txt': 'text/plain; charset=utf-8',
    };
    // Extension from the last path segment only. SPA routes (/s/:id share
    // page, /s/code/:code, /drop/:slug) have no extension: ASSETS answers
    // them with the HTML shell, but the stored asset MIME is
    // application/octet-stream, so browsers downloaded the 0.8 KB shell
    // as a "data packet" instead of opening the share page (2026-12-11).
    const lastSegment = p.slice(p.lastIndexOf('/') + 1);
    const dot = lastSegment.lastIndexOf('.');
    const ext = p === '/' ? '.html' : dot > 0 ? lastSegment.slice(dot).toLowerCase() : '';
    const isShell = !p.startsWith('/assets/') && !mime[ext];
    if (mime[ext]) headers.set('Content-Type', mime[ext]);
    else if (isShell) headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.delete('Content-Disposition');
    if (p.startsWith('/assets/')) headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    else if (isShell || p === '/' || p.endsWith('.html') || p === '/manifest.webmanifest' || p === '/sw.js')
      headers.set('Cache-Control', 'no-cache, must-revalidate');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  if (assetRes.status !== 404) {
    // SPA fallback may return the HTML shell with 200 for a missing chunk.
    if (path.startsWith('/assets/')) {
      const peek = (await assetRes.clone().text()).slice(0, 64).trimStart().toLowerCase();
      if (peek.startsWith('<!doctype') || peek.startsWith('<html')) return errorJson(404, '未找到');
    }
    return withCache(assetRes, path);
  }
  // Never serve the HTML shell for a missing hashed asset: a stale cached
  // index referencing a deleted chunk would get HTML-as-JS, the app would
  // never boot, and the login form would native-submit/reload forever.
  if (path.startsWith('/assets/')) return errorJson(404, '未找到');
  // SPA route (e.g. /s/:id share page): serve the app shell.
  return withCache(await c.env.ASSETS.fetch(new Request(new URL('/', url), c.req.raw)), '/');
});

app.all('*', () => errorJson(404, '未找到'));

export default app;
